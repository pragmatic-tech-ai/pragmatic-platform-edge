import { Duplex } from 'node:stream'
import { CloseStream, OpenStream, StreamCloseReason, StreamOpened, TunnelFields, TunnelFrames, TunnelReady, type TunnelFrame } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { ITunnelSocket } from './tunnel-socket.js'

/** The tunnel went away while a stream was open or being opened (the edge's own reason; a dead tunnel carries no frame). */
export class TunnelLostError extends Error
{
    public static readonly ReasonCode = 'tunnel-lost'
    private static readonly ErrorName = 'TunnelLostError'

    public readonly Reason = TunnelLostError.ReasonCode

    public constructor()
    {
        super(TunnelLostError.ReasonCode)
        this.name = TunnelLostError.ErrorName
    }
}

/** The agent (or the tunnel's own announcement) refused to open a stream for the name, or did not answer in time. */
export class StreamRefusedError extends Error
{
    private static readonly ErrorName = 'StreamRefusedError'

    public constructor(public readonly Reason: StreamCloseReason)
    {
        super(Reason)
        this.name = StreamRefusedError.ErrorName
    }
}

/** A client did not read what the agent sent for its stream: the stream is reset, the tunnel and every other stream go on. */
export class StreamOverflowError extends Error
{
    private static readonly ErrorName = 'StreamOverflowError'

    public constructor()
    {
        super(StreamCloseReason.Error)
        this.name = StreamOverflowError.ErrorName
    }
}

/** The tunnel already carries its maximum number of streams. */
export class TunnelCapacityError extends Error
{
    private static readonly ErrorName = 'TunnelCapacityError'

    public constructor()
    {
        super(StreamCloseReason.Capacity)
        this.name = TunnelCapacityError.ErrorName
    }
}

/** The agent sent something the tunnel protocol does not allow. */
class TunnelViolation extends Error
{
}

export interface AgentTunnelOptions
{
    /** How long the agent has to answer an `open-stream` (default 10 s). */
    OpenTimeoutMs?: number
    /** How often a write held back by back-pressure checks the socket again (default 10 ms). */
    PollMs?: number
    /** Bytes the agent may have sent for one stream that its client has not read yet; more resets that stream (default 4 MiB). */
    StreamBufferBytes?: number
}

/** A stream the edge asked the agent to open and the agent has not yet answered. */
class PendingOpen
{
    public constructor(public readonly Resolve: (stream: TunnelStream) => void, public readonly Reject: (error: Error) => void, public readonly Stream: TunnelStream, public readonly Timer: NodeJS.Timeout)
    {
    }
}

/**
 * One stream of a tunnel as a Node duplex: what is written goes to the agent in binary frames, what the agent sends is
 * read. Ending or destroying it tells the agent (`close-stream`) unless the agent closed it first; a stream the tunnel
 * lost is destroyed with a TunnelLostError. Writes complete only while the tunnel's socket is not backed up.
 */
export class TunnelStream extends Duplex
{
    public static readonly HighWaterMark = 256 * 1024
    private remoteClosed = false

    public constructor(private readonly tunnel: AgentTunnel, public readonly StreamId: number)
    {
        super({ allowHalfOpen: false, readableHighWaterMark: TunnelStream.HighWaterMark, writableHighWaterMark: AgentTunnel.FrameBytes })
    }

    /** The agent closed the stream: what it sent is delivered, then both directions end. */
    public RemoteClose(reason: StreamCloseReason): void
    {
        this.remoteClosed = true
        if (reason === StreamCloseReason.Done)
        {
            this.push(null)
            this.end()
        }
        else
        {
            this.destroy(new StreamRefusedError(reason))
        }
    }

    /** The agent's bytes, and how many the reader has not taken yet. */
    public Deliver(payload: Buffer): number
    {
        this.push(payload)
        return this.readableLength
    }

    public override _read(): void
    {
        // The agent pushes; nothing is pulled.
    }

    public override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void
    {
        this.tunnel.Write(this.StreamId, chunk, callback)
    }

    public override _final(callback: (error?: Error | null) => void): void
    {
        callback()
        if (!this.remoteClosed)
        {
            // The client is done: both directions end together (what the agent still had to send is not wanted).
            this.destroy()
        }
    }

    public override _destroy(error: Error | null, callback: (error?: Error | null) => void): void
    {
        this.tunnel.Release(this.StreamId, this.remoteClosed || error instanceof TunnelLostError ? undefined : (error === null ? StreamCloseReason.Done : StreamCloseReason.Error))
        callback(error)
    }
}

/**
 * One agent's tunnel on the edge: the WebSocket, the SNI names the platform admitted for it, and the streams multiplexed
 * over it. The edge opens streams (ids 1 to 2^31-1, at most 64 at once); the agent answers `stream-opened` or
 * `close-stream`. Data frames are `[u32 big-endian stream id][payload of at most 64 KiB]`. A write waits while the socket
 * has more than 1 MiB buffered. The tunnel's socket is never paused for one client: a stream whose client leaves more than
 * `StreamBufferBytes` unread is reset instead, so a client that stops reading cannot stall the other streams or starve the
 * heartbeat. When the tunnel closes every stream is destroyed with a TunnelLostError
 * and nothing more is accepted. Anything the agent sends that the protocol does not allow closes the tunnel.
 */
export class AgentTunnel
{
    public static readonly MaxStreams = 64
    public static readonly FrameBytes = 64 * 1024
    public static readonly BufferLimitBytes = 1024 * 1024
    public static readonly DefaultOpenTimeoutMs = 10_000
    public static readonly DefaultPollMs = 10
    public static readonly DefaultStreamBufferBytes = 4 * 1024 * 1024
    private static readonly IdBytes = 4

    private names: Set<string>
    private closed = false
    private nextId = 1
    private readonly streams = new Map<number, TunnelStream>()
    private readonly pending = new Map<number, PendingOpen>()
    private readonly onClosed: Array<() => void> = []
    private readonly openTimeoutMs: number
    private readonly pollMs: number
    private readonly streamBufferBytes: number

    public constructor(private readonly socket: ITunnelSocket, names: readonly string[], options: AgentTunnelOptions = {})
    {
        this.names = new Set(names)
        this.openTimeoutMs = options.OpenTimeoutMs ?? AgentTunnel.DefaultOpenTimeoutMs
        this.pollMs = options.PollMs ?? AgentTunnel.DefaultPollMs
        this.streamBufferBytes = options.StreamBufferBytes ?? AgentTunnel.DefaultStreamBufferBytes
        socket.OnText(text => this.OnText(text))
        socket.OnBinary(frame => this.OnBinary(frame))
        socket.OnClose(() => this.Lose())
    }

    public get Names(): ReadonlySet<string>
    {
        return this.names
    }

    public get StreamCount(): number
    {
        return this.streams.size
    }

    public get IsClosed(): boolean
    {
        return this.closed
    }

    public Serves(name: string): boolean
    {
        return !this.closed && this.names.has(name)
    }

    /** Replaces the names this tunnel serves and tells the agent (`ready`). */
    public Announce(names: readonly string[]): void
    {
        this.names = new Set(names)
        this.Send(new TunnelReady([...this.names]))
    }

    /** Stops serving `name` (a newer tunnel took it) and tells the agent. */
    public Withdraw(name: string): void
    {
        if (this.names.delete(name))
        {
            this.Send(new TunnelReady([...this.names]))
        }
    }

    public OnClosed(handler: () => void): void
    {
        this.onClosed.push(handler)
    }

    /** Closes the tunnel from the edge's side (shutdown, eviction). */
    public Close(): void
    {
        this.socket.Close()
        this.Lose()
    }

    /** Asks the agent for a stream to the hive's ingress for SNI `name`. */
    public OpenStream(name: string): Promise<TunnelStream>
    {
        if (this.closed)
        {
            return Promise.reject(new TunnelLostError())
        }
        if (!this.names.has(name))
        {
            return Promise.reject(new StreamRefusedError(StreamCloseReason.UnknownName))
        }
        if (this.streams.size + this.pending.size >= AgentTunnel.MaxStreams)
        {
            return Promise.reject(new TunnelCapacityError())
        }
        const id = this.NextId()
        const stream = new TunnelStream(this, id)
        return new Promise((resolve, reject) =>
        {
            const timer = setTimeout(() =>
            {
                this.pending.delete(id)
                this.Send(new CloseStream(id, StreamCloseReason.Idle))
                reject(new StreamRefusedError(StreamCloseReason.Idle))
            }, this.openTimeoutMs)
            this.pending.set(id, new PendingOpen(resolve, reject, stream, timer))
            this.Send(new OpenStream(id, name))
        })
    }

    /** Sends a stream's bytes in frames; completes when the socket has taken them and is no longer backed up. */
    public Write(id: number, chunk: Buffer, callback: (error?: Error | null) => void): void
    {
        const frames: Buffer[] = []
        for (let at = 0; at < chunk.length; at += AgentTunnel.FrameBytes)
        {
            const header = Buffer.alloc(AgentTunnel.IdBytes)
            header.writeUInt32BE(id, 0)
            frames.push(Buffer.concat([header, chunk.subarray(at, at + AgentTunnel.FrameBytes)]))
        }
        this.SendFrames(frames, 0, callback)
    }

    /** Forgets a stream, telling the agent why when it did not close it itself. */
    public Release(id: number, reason: StreamCloseReason | undefined): void
    {
        this.streams.delete(id)
        if (reason !== undefined && !this.closed)
        {
            this.Send(new CloseStream(id, reason))
        }
    }

    private SendFrames(frames: Buffer[], index: number, callback: (error?: Error | null) => void): void
    {
        if (this.closed)
        {
            callback(new TunnelLostError())
            return
        }
        const frame = frames[index]
        if (frame === undefined)
        {
            this.WaitForDrain(callback)
            return
        }
        this.socket.SendBinary(frame, error =>
        {
            if (error !== undefined)
            {
                callback(error)
                return
            }
            this.SendFrames(frames, index + 1, callback)
        })
    }

    private WaitForDrain(callback: (error?: Error | null) => void): void
    {
        if (this.closed)
        {
            callback(new TunnelLostError())
        }
        else if (this.socket.BufferedAmount <= AgentTunnel.BufferLimitBytes)
        {
            callback()
        }
        else
        {
            setTimeout(() => this.WaitForDrain(callback), this.pollMs)
        }
    }

    private OnText(text: string): void
    {
        let frame: TunnelFrame
        try
        {
            frame = TunnelFrames.Decode(text)
        }
        catch
        {
            this.Violate()
            return
        }
        try
        {
            this.Take(frame)
        }
        catch (error)
        {
            if (!(error instanceof TunnelViolation))
            {
                throw error
            }
            this.Violate()
        }
    }

    private Take(frame: TunnelFrame): void
    {
        if (frame instanceof StreamOpened)
        {
            this.TakeOpened(frame.StreamId)
        }
        else if (frame instanceof CloseStream)
        {
            this.TakeClose(frame)
        }
        else
        {
            throw new TunnelViolation()
        }
    }

    private TakeOpened(id: number): void
    {
        const open = this.pending.get(id)
        if (open === undefined)
        {
            this.RequireAllocated(id)
            return
        }
        clearTimeout(open.Timer)
        this.pending.delete(id)
        this.streams.set(id, open.Stream)
        open.Resolve(open.Stream)
    }

    private TakeClose(frame: CloseStream): void
    {
        const open = this.pending.get(frame.StreamId)
        if (open !== undefined)
        {
            clearTimeout(open.Timer)
            this.pending.delete(frame.StreamId)
            open.Reject(new StreamRefusedError(frame.Reason))
            return
        }
        const stream = this.streams.get(frame.StreamId)
        if (stream === undefined)
        {
            this.RequireAllocated(frame.StreamId)
            return
        }
        stream.RemoteClose(frame.Reason)
    }

    /** An id the edge never handed out cannot be answered; one it handed out and has forgotten is a late answer. */
    private RequireAllocated(id: number): void
    {
        if (id >= this.nextId)
        {
            throw new TunnelViolation()
        }
    }

    private OnBinary(frame: Buffer): void
    {
        if (frame.length < AgentTunnel.IdBytes || frame.length - AgentTunnel.IdBytes > AgentTunnel.FrameBytes)
        {
            this.Violate()
            return
        }
        const id = frame.readUInt32BE(0)
        const stream = this.streams.get(id)
        if (stream === undefined)
        {
            if (id >= this.nextId)
            {
                this.Violate()
            }
            return
        }
        if (stream.Deliver(frame.subarray(AgentTunnel.IdBytes)) > this.streamBufferBytes)
        {
            stream.destroy(new StreamOverflowError())
        }
    }

    private NextId(): number
    {
        let id = this.nextId
        while (this.streams.has(id) || this.pending.has(id))
        {
            id = id >= TunnelFields.MaxStreamId ? 1 : id + 1
        }
        this.nextId = id >= TunnelFields.MaxStreamId ? 1 : id + 1
        return id
    }

    private Send(frame: TunnelFrame): void
    {
        if (!this.closed)
        {
            this.socket.SendText(TunnelFrames.Encode(frame))
        }
    }

    private Violate(): void
    {
        this.Close()
    }

    /** The socket is gone: every stream and pending open ends with a TunnelLostError. */
    private Lose(): void
    {
        if (this.closed)
        {
            return
        }
        this.closed = true
        for (const open of this.pending.values())
        {
            clearTimeout(open.Timer)
            open.Reject(new TunnelLostError())
        }
        this.pending.clear()
        const streams = [...this.streams.values()]
        this.streams.clear()
        for (const stream of streams)
        {
            stream.destroy(new TunnelLostError())
        }
        for (const handler of this.onClosed)
        {
            handler()
        }
    }
}
