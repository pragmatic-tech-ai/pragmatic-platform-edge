import { CloseStream, OpenStream, StreamOpened, TunnelFrames, TunnelReady, type TunnelFrame } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { ITunnelSocket } from '../tunnel-socket.js'

/** One binary frame the edge sent: the stream and its payload. */
export class SentData
{
    public constructor(public readonly StreamId: number, public readonly Payload: Buffer)
    {
    }
}

/**
 * The agent's end of a tunnel, in memory: it records every frame the edge sends, acknowledges each `open-stream` (unless
 * told not to), and can send frames back as the agent would.
 */
export class FakeTunnelSocket implements ITunnelSocket
{
    public BufferedAmount = 0
    public Closed = false
    public ReadingPaused = false
    public AutoOpen = true
    public readonly Control: TunnelFrame[] = []
    public readonly Data: SentData[] = []
    private text: (text: string) => void = () => undefined
    private binary: (frame: Buffer) => void = () => undefined
    private closed: () => void = () => undefined

    public SendText(text: string): void
    {
        const frame = TunnelFrames.Decode(text)
        this.Control.push(frame)
        if (frame instanceof OpenStream && this.AutoOpen)
        {
            this.AgentSays(new StreamOpened(frame.StreamId))
        }
    }

    public SendBinary(frame: Buffer, done: (error?: Error) => void): void
    {
        this.Data.push(new SentData(frame.readUInt32BE(0), frame.subarray(4)))
        done()
    }

    public Close(): void
    {
        if (!this.Closed)
        {
            this.Closed = true
            this.closed()
        }
    }

    public PauseReading(): void
    {
        this.ReadingPaused = true
    }

    public ResumeReading(): void
    {
        this.ReadingPaused = false
    }

    public OnText(handler: (text: string) => void): void
    {
        this.text = handler
    }

    public OnBinary(handler: (frame: Buffer) => void): void
    {
        this.binary = handler
    }

    public OnClose(handler: () => void): void
    {
        this.closed = handler
    }

    /** The agent sends a control frame. */
    public AgentSays(frame: TunnelFrame): void
    {
        this.text(TunnelFrames.Encode(frame))
    }

    /** The agent sends stream bytes. */
    public AgentSends(streamId: number, payload: Buffer): void
    {
        const header = Buffer.alloc(4)
        header.writeUInt32BE(streamId, 0)
        this.binary(Buffer.concat([header, payload]))
    }

    /** The agent's socket drops. */
    public Drop(): void
    {
        this.Closed = true
        this.closed()
    }

    public OpenedStreamIds(): number[]
    {
        return this.Control.filter((frame): frame is OpenStream => frame instanceof OpenStream).map(frame => frame.StreamId)
    }

    public ReadyNames(): string[][]
    {
        return this.Control.filter((frame): frame is TunnelReady => frame instanceof TunnelReady).map(frame => [...frame.Names])
    }

    public ClosedStreams(): CloseStream[]
    {
        return this.Control.filter((frame): frame is CloseStream => frame instanceof CloseStream)
    }

    /** The bytes the edge sent on `streamId`, joined. */
    public DataOf(streamId: number): Buffer
    {
        return Buffer.concat(this.Data.filter(entry => entry.StreamId === streamId).map(entry => entry.Payload))
    }
}
