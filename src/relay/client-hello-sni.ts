import type { Socket } from 'node:net'
import { ProtocolNames } from '@pragmatic-tech-ai/pragmatic-hive-protocol'

/** Why a connection's ClientHello was not accepted. */
export enum ClientHelloRefusalReason
{
    Timeout = 'timeout',
    Closed = 'closed',
    TooLarge = 'too-large',
    NotTls = 'not-tls',
    Malformed = 'malformed',
    NoSni = 'no-sni',
}

/** A ClientHello that cannot be relayed; the reason is the only thing it says (no bytes of the connection). */
export class ClientHelloRefusal extends Error
{
    private static readonly ErrorName = 'ClientHelloRefusal'

    public constructor(public readonly Reason: ClientHelloRefusalReason)
    {
        super(Reason)
        this.name = ClientHelloRefusal.ErrorName
    }
}

/** The SNI of a connection and every byte read to find it (all of which still have to be forwarded). */
export interface ClientHelloRead
{
    Name: string
    Buffered: Buffer
}

/** What parsing the bytes so far found. */
export class HelloParse
{
    public static readonly NeedMore = new HelloParse(undefined, undefined)

    public constructor(public readonly Name: string | undefined, public readonly Refusal: ClientHelloRefusalReason | undefined)
    {
    }

    public static Found(name: string): HelloParse
    {
        return new HelloParse(name, undefined)
    }

    public static Refused(reason: ClientHelloRefusalReason): HelloParse
    {
        return new HelloParse(undefined, reason)
    }
}

/**
 * Reads the SNI out of a TLS ClientHello without consuming it: every byte read is handed back in `Buffered`, so the
 * caller forwards the connection byte for byte and the TLS handshake happens between the client and the hive. The
 * hello may arrive in any number of TCP segments and handshake records; it is refused when it does not arrive in time
 * (10 s), is longer than 16 KiB, is not a TLS handshake, or has no usable server name. Nothing here terminates TLS or
 * looks past the extensions' server_name entry (with ECH the outer, public name is what it reads).
 */
export class ClientHelloSni
{
    public static readonly DefaultTimeoutMs = 10_000
    public static readonly DefaultMaxBytes = 16_384
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly CloseEvent = 'close'
    private static readonly ErrorEvent = 'error'
    private static readonly RecordHeaderBytes = 5
    private static readonly MaxRecordBytes = 16_384
    private static readonly HandshakeRecord = 0x16
    private static readonly TlsMajor = 3
    private static readonly ClientHelloType = 1
    private static readonly HandshakeHeaderBytes = 4
    private static readonly ServerNameExtension = 0
    private static readonly HostNameType = 0
    private static readonly Latin1 = 'latin1'
    private static readonly RandomBytes = 32
    private static readonly VersionBytes = 2

    /** Reads until the ClientHello's SNI is known; rejects with a ClientHelloRefusal and leaves the socket to the caller. */
    public static Read(socket: Socket, timeoutMs: number = ClientHelloSni.DefaultTimeoutMs, maxBytes: number = ClientHelloSni.DefaultMaxBytes): Promise<ClientHelloRead>
    {
        const C = ClientHelloSni
        return new Promise((resolve, reject) =>
        {
            let buffered = Buffer.alloc(0)
            let settled = false
            const finish = (outcome: ClientHelloRead | ClientHelloRefusalReason): void =>
            {
                if (settled)
                {
                    return
                }
                settled = true
                clearTimeout(timer)
                socket.off(C.DataEvent, onData)
                socket.off(C.EndEvent, onClosed)
                socket.off(C.CloseEvent, onClosed)
                socket.off(C.ErrorEvent, onClosed)
                socket.pause()
                if (typeof outcome === 'string')
                {
                    reject(new ClientHelloRefusal(outcome))
                }
                else
                {
                    resolve(outcome)
                }
            }
            const onData = (chunk: Buffer): void =>
            {
                buffered = Buffer.concat([buffered, chunk])
                if (buffered.length > maxBytes)
                {
                    finish(ClientHelloRefusalReason.TooLarge)
                    return
                }
                const parsed = C.Parse(buffered, maxBytes)
                if (parsed.Refusal !== undefined)
                {
                    finish(parsed.Refusal)
                }
                else if (parsed.Name !== undefined)
                {
                    finish({ Name: parsed.Name, Buffered: buffered })
                }
            }
            const onClosed = (): void => finish(ClientHelloRefusalReason.Closed)
            const timer = setTimeout(() => finish(ClientHelloRefusalReason.Timeout), timeoutMs)
            socket.on(C.DataEvent, onData)
            socket.on(C.EndEvent, onClosed)
            socket.on(C.CloseEvent, onClosed)
            socket.on(C.ErrorEvent, onClosed)
        })
    }

    /** The result of parsing the bytes read so far (exposed for tests of the parser on its own). */
    public static Parse(bytes: Buffer, maxBytes: number = ClientHelloSni.DefaultMaxBytes): HelloParse
    {
        const C = ClientHelloSni
        const handshake = C.HandshakeBytes(bytes)
        if (handshake instanceof HelloParse)
        {
            return handshake
        }
        if (handshake.length < C.HandshakeHeaderBytes)
        {
            return HelloParse.NeedMore
        }
        if (handshake[0] !== C.ClientHelloType)
        {
            return HelloParse.Refused(ClientHelloRefusalReason.NotTls)
        }
        const length = (handshake[1] as number) * 65536 + (handshake[2] as number) * 256 + (handshake[3] as number)
        if (length + C.HandshakeHeaderBytes + C.RecordHeaderBytes > maxBytes)
        {
            return HelloParse.Refused(ClientHelloRefusalReason.TooLarge)
        }
        if (handshake.length < length + C.HandshakeHeaderBytes)
        {
            return HelloParse.NeedMore
        }
        return C.NameOf(handshake.subarray(C.HandshakeHeaderBytes, C.HandshakeHeaderBytes + length))
    }

    /** The handshake-layer bytes of the complete records so far, or a result that already settles it. */
    private static HandshakeBytes(bytes: Buffer): Buffer | HelloParse
    {
        const C = ClientHelloSni
        const parts: Buffer[] = []
        let at = 0
        while (at < bytes.length)
        {
            if (bytes[at] !== C.HandshakeRecord)
            {
                return HelloParse.Refused(ClientHelloRefusalReason.NotTls)
            }
            if (bytes.length - at > 1 && bytes[at + 1] !== C.TlsMajor)
            {
                return HelloParse.Refused(ClientHelloRefusalReason.NotTls)
            }
            if (bytes.length - at < C.RecordHeaderBytes)
            {
                break
            }
            const length = bytes.readUInt16BE(at + 3)
            if (length === 0 || length > C.MaxRecordBytes)
            {
                return HelloParse.Refused(ClientHelloRefusalReason.Malformed)
            }
            if (bytes.length - at < C.RecordHeaderBytes + length)
            {
                break
            }
            parts.push(bytes.subarray(at + C.RecordHeaderBytes, at + C.RecordHeaderBytes + length))
            at += C.RecordHeaderBytes + length
        }
        return Buffer.concat(parts)
    }

    /** The server name in a complete ClientHello body (everything after the handshake header). */
    private static NameOf(hello: Buffer): HelloParse
    {
        const C = ClientHelloSni
        const bad = HelloParse.Refused(ClientHelloRefusalReason.Malformed)
        let at = C.VersionBytes + C.RandomBytes
        const skip = (lengthBytes: number): boolean =>
        {
            if (at + lengthBytes > hello.length)
            {
                return false
            }
            const size = lengthBytes === 1 ? hello.readUInt8(at) : hello.readUInt16BE(at)
            at += lengthBytes + size
            return at <= hello.length
        }
        if (!skip(1) || !skip(2) || !skip(1))
        {
            return bad
        }
        if (at === hello.length)
        {
            return HelloParse.Refused(ClientHelloRefusalReason.NoSni)
        }
        if (at + 2 > hello.length)
        {
            return bad
        }
        const end = at + 2 + hello.readUInt16BE(at)
        at += 2
        if (end > hello.length)
        {
            return bad
        }
        while (at + 4 <= end)
        {
            const type = hello.readUInt16BE(at)
            const size = hello.readUInt16BE(at + 2)
            at += 4
            if (at + size > end)
            {
                return bad
            }
            if (type === C.ServerNameExtension)
            {
                return C.NameFrom(hello.subarray(at, at + size))
            }
            at += size
        }
        return HelloParse.Refused(ClientHelloRefusalReason.NoSni)
    }

    private static NameFrom(extension: Buffer): HelloParse
    {
        const C = ClientHelloSni
        if (extension.length < 2 || extension.readUInt16BE(0) + 2 !== extension.length)
        {
            return HelloParse.Refused(ClientHelloRefusalReason.Malformed)
        }
        let at = 2
        while (at + 3 <= extension.length)
        {
            const type = extension.readUInt8(at)
            const size = extension.readUInt16BE(at + 1)
            at += 3
            if (at + size > extension.length)
            {
                return HelloParse.Refused(ClientHelloRefusalReason.Malformed)
            }
            if (type === C.HostNameType)
            {
                const name = extension.subarray(at, at + size).toString(C.Latin1)
                return ProtocolNames.HostName.test(name) ? HelloParse.Found(name) : HelloParse.Refused(ClientHelloRefusalReason.Malformed)
            }
            at += size
        }
        return HelloParse.Refused(ClientHelloRefusalReason.NoSni)
    }
}
