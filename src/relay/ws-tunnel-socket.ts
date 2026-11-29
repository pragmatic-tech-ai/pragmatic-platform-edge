import type { WebSocket } from 'ws'
import type { ITunnelSocket } from './tunnel-socket.js'

/** A `ws` WebSocket as the relay's tunnel socket. */
export class WsTunnelSocket implements ITunnelSocket
{
    private static readonly MessageEvent = 'message'
    private static readonly CloseEvent = 'close'
    private static readonly ErrorEvent = 'error'

    public constructor(private readonly socket: WebSocket)
    {
        socket.on(WsTunnelSocket.ErrorEvent, () => socket.terminate())
    }

    public get BufferedAmount(): number
    {
        return this.socket.bufferedAmount
    }

    public SendText(text: string): void
    {
        this.socket.send(text, { binary: false })
    }

    public SendBinary(frame: Buffer, done: (error?: Error) => void): void
    {
        this.socket.send(frame, { binary: true }, error => done(error ?? undefined))
    }

    public Close(): void
    {
        this.socket.terminate()
    }

    public PauseReading(): void
    {
        this.socket.pause()
    }

    public ResumeReading(): void
    {
        this.socket.resume()
    }

    public OnText(handler: (text: string) => void): void
    {
        this.socket.on(WsTunnelSocket.MessageEvent, (data, isBinary) =>
        {
            if (!isBinary)
            {
                handler(WsTunnelSocket.Bytes(data).toString())
            }
        })
    }

    public OnBinary(handler: (frame: Buffer) => void): void
    {
        this.socket.on(WsTunnelSocket.MessageEvent, (data, isBinary) =>
        {
            if (isBinary)
            {
                handler(WsTunnelSocket.Bytes(data))
            }
        })
    }

    public OnClose(handler: () => void): void
    {
        this.socket.on(WsTunnelSocket.CloseEvent, handler)
    }

    private static Bytes(data: Buffer | ArrayBuffer | Buffer[]): Buffer
    {
        if (Array.isArray(data))
        {
            return Buffer.concat(data)
        }
        return Buffer.isBuffer(data) ? data : Buffer.from(data)
    }
}
