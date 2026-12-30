declare module 'ws' {
  import { EventEmitter } from 'node:events';
  import type { Server as HttpServer } from 'node:http';

  class WebSocket extends EventEmitter {
    static readonly CONNECTING: number;
    static readonly OPEN: number;
    static readonly CLOSING: number;
    static readonly CLOSED: number;
    readyState: number;
    constructor(url: string, options?: {
      handshakeTimeout?: number;
      perMessageDeflate?: boolean;
      maxPayload?: number;
    });
    send(data: string | Uint8Array): void;
    close(code?: number): void;
    terminate(): void;
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
    on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }

  class WebSocketServer extends EventEmitter {
    constructor(options: { server: HttpServer });
    close(callback?: () => void): void;
    on(event: 'connection', listener: (socket: WebSocket) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }

  export { WebSocket, WebSocketServer };
  export default WebSocket;
}
