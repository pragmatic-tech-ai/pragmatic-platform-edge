/**
 * The one WebSocket an agent's tunnel runs on, as the relay sees it: text frames carry the control plane, binary frames
 * the stream bytes. `WsTunnelSocket` adapts a `ws` socket to it; tests use an in-memory one.
 */
export interface ITunnelSocket
{
    /** Bytes accepted by `SendBinary` or `SendText` that the network has not taken yet. */
    readonly BufferedAmount: number
    SendText(text: string): void
    /** Sends one binary frame; `done` runs when the socket has taken it (or failed to). */
    SendBinary(frame: Buffer, done: (error?: Error) => void): void
    /** Closes the socket without waiting. */
    Close(): void
    /** Stops (and resumes) reading frames from the network: the other side then waits. */
    PauseReading(): void
    ResumeReading(): void
    OnText(handler: (text: string) => void): void
    OnBinary(handler: (frame: Buffer) => void): void
    OnClose(handler: () => void): void
}
