// Minimal typing for the `ws` WebSocket client (Node 20 has no global WebSocket).
declare module "ws" {
  class WebSocket {
    constructor(url: string, opts?: { headers?: Record<string, string>; handshakeTimeout?: number });
    readonly readyState: number;
    static readonly OPEN: number;
    send(data: string): void;
    close(): void;
    terminate(): void;
    on(event: "open" | "close", cb: () => void): this;
    on(event: "message", cb: (data: { toString(): string }) => void): this;
    on(event: "error", cb: (err: Error) => void): this;
  }
  export default WebSocket;
}
