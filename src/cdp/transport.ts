import type { Readable, Writable } from 'node:stream';
import WebSocket from 'ws';
import { BpError } from '../protocol/errors.js';

export interface CdpTransport {
  send(message: string): void;
  onMessage(cb: (message: string) => void): void;
  onClose(cb: (err?: Error) => void): void;
  close(): Promise<void>;
}

/**
 * Zero-TCP-overhead NUL-delimited (\0) CDP Pipe Transport over Chromium stdio[3] & stdio[4].
 * Uses Buffer chunk accumulation to avoid intermediate string allocations on multi-MB DOMSnapshots.
 */
export class PipeTransport implements CdpTransport {
  private readonly pipeWrite: Writable;
  private readonly pipeRead: Readable;
  private pendingBuffers: Buffer[] = [];
  private messageCallback?: (message: string) => void;
  private closeCallback?: (err?: Error) => void;
  private closed = false;

  constructor(pipeWrite: Writable, pipeRead: Readable) {
    this.pipeWrite = pipeWrite;
    this.pipeRead = pipeRead;

    this.pipeRead.on('data', (chunk: Buffer) => this.handleChunk(chunk));
    this.pipeRead.on('end', () => this.triggerClose());
    this.pipeRead.on('error', (err) => this.triggerClose(err));
    this.pipeWrite.on('error', (err) => this.triggerClose(err));
  }

  private handleChunk(chunk: Buffer): void {
    let offset = 0;
    let nulIndex = chunk.indexOf(0, offset);

    if (nulIndex === -1) {
      this.pendingBuffers.push(chunk);
      return;
    }

    while (nulIndex !== -1) {
      const slice = chunk.subarray(offset, nulIndex);
      let fullBuffer: Buffer;
      if (this.pendingBuffers.length === 0) {
        fullBuffer = slice;
      } else {
        this.pendingBuffers.push(slice);
        fullBuffer = Buffer.concat(this.pendingBuffers);
        this.pendingBuffers = [];
      }

      const text = fullBuffer.toString('utf8');
      if (text.length > 0 && this.messageCallback) {
        this.messageCallback(text);
      }

      offset = nulIndex + 1;
      nulIndex = chunk.indexOf(0, offset);
    }

    if (offset < chunk.length) {
      this.pendingBuffers.push(chunk.subarray(offset));
    }
  }

  private triggerClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingBuffers = [];
    this.closeCallback?.(err);
  }

  send(message: string): void {
    if (this.closed) {
      throw new BpError('BROWSER_NOT_CONNECTED', 'CDP pipe transport is closed');
    }
    this.pipeWrite.write(message + '\0', 'utf8');
  }

  onMessage(cb: (message: string) => void): void {
    this.messageCallback = cb;
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCallback = cb;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pendingBuffers = [];
    try {
      this.pipeWrite.end();
      this.pipeRead.destroy();
    } catch {
      // ignore stream teardown errors
    }
  }
}

/**
 * High-throughput WebSocket CDP Transport (used for Chrome 144+ DevToolsActivePort & Extension Relay).
 */
export class WebSocketTransport implements CdpTransport {
  private readonly ws: WebSocket;
  private messageCallback?: (message: string) => void;
  private closeCallback?: (err?: Error) => void;
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.on('message', (data) => {
      if (!this.messageCallback) return;
      const str = typeof data === 'string' ? data : data.toString('utf8');
      this.messageCallback(str);
    });
    this.ws.on('close', () => {
      if (this.closed) return;
      this.closed = true;
      this.closeCallback?.();
    });
    this.ws.on('error', (err) => {
      if (this.closed) return;
      this.closed = true;
      this.closeCallback?.(err);
    });
  }

  static async connect(wsUrl: string, timeoutMs = 30_000): Promise<WebSocketTransport> {
    return new Promise<WebSocketTransport>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        perMessageDeflate: false,
        maxPayload: 256 * 1024 * 1024,
      });

      const timer = setTimeout(() => {
        ws.terminate();
        reject(
          new BpError(
            'ATTACH_FAILED',
            `Timed out after ${timeoutMs}ms waiting for CDP WebSocket handshake at ${wsUrl}`,
            {
              suggestion:
                'If attaching to live Chrome 144+, ensure you clicked "Allow" on the Chrome remote debugging prompt.',
            }
          )
        );
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        resolve(new WebSocketTransport(ws));
      });

      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(
          new BpError('ATTACH_FAILED', `Failed to connect to CDP WebSocket ${wsUrl}: ${err.message}`, {
            cause: err,
          })
        );
      });
    });
  }

  static fromAcceptedSocket(ws: WebSocket): WebSocketTransport {
    return new WebSocketTransport(ws);
  }

  send(message: string): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new BpError('BROWSER_NOT_CONNECTED', 'CDP WebSocket transport is not open');
    }
    this.ws.send(message);
  }

  onMessage(cb: (message: string) => void): void {
    this.messageCallback = cb;
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCallback = cb;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once('close', () => resolve());
      this.ws.close();
      setTimeout(() => {
        this.ws.terminate();
        resolve();
      }, 500);
    });
  }
}
