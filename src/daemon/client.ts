import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BpError } from '../protocol/errors.js';
import type { DaemonMethod, DaemonRequest, DaemonResponse } from '../protocol/ipc.js';
import { BP_VERSION } from '../protocol/version.js';
import { getDefaultDaemonEndpoint } from './server.js';

interface PendingRpc {
  resolve: (val: { result: any; serverVersion?: string }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Sub-2ms Named Pipe / Unix Socket IPC Client with automatic detached daemon startup,
 * version-parity self-healing on stale idle daemons, and optional persistent multiplexed socket
 * (used by long-lived MCP servers to eliminate per-call connection setup overhead).
 */
export class DaemonClient {
  private readonly endpoint: string;
  private readonly persistent: boolean;
  private reqCounter = 1;
  private versionVerified = false;
  private versionWarned = false;

  // Persistent multiplexed socket state
  private sharedSocket?: net.Socket;
  private sharedConnectPromise?: Promise<net.Socket>;
  private sharedBuf = '';
  private readonly pendingShared = new Map<string, PendingRpc>();

  constructor(endpoint = getDefaultDaemonEndpoint(), options?: { persistent?: boolean }) {
    this.endpoint = endpoint;
    this.persistent = Boolean(options?.persistent);
  }

  async call<T = any>(
    method: DaemonMethod,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 45_000
  ): Promise<T> {
    // Before launching/attaching a brand-new session, verify no stale idle daemon from an older version is lingering
    if (!this.versionVerified && (method === 'session.open' || method === 'session.attach')) {
      await this.recycleStaleDaemonIfIdle();
    }

    const id = `r_${process.pid}_${this.reqCounter++}`;
    const payload: DaemonRequest = { id, method, ...(sessionId ? { sessionId } : {}), params };

    // Fast path: connect directly without a separate pre-flight probe socket (saves 1 socket handshake per RPC!)
    try {
      const { result, serverVersion } = await this.sendRequest<T>(payload, timeoutMs);
      this.handleVersionCheck(serverVersion);
      return result;
    } catch (err: any) {
      const code = err?.code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE' || code === 'ECONNRESET') {
        this.teardownSharedSocket();
        await this.ensureDaemonRunning();
        const { result, serverVersion } = await this.sendRequest<T>(payload, timeoutMs);
        this.handleVersionCheck(serverVersion);
        return result;
      }
      // If a stale daemon rejected a newer RPC method, automatically upgrade it when idle and retry once
      if (
        err instanceof BpError &&
        err.code === 'INVALID_PARAMS' &&
        err.message.startsWith('Unknown daemon method:') &&
        (await this.recycleStaleDaemonIfIdle())
      ) {
        const { result, serverVersion } = await this.sendRequest<T>(payload, timeoutMs);
        this.handleVersionCheck(serverVersion);
        return result;
      }
      throw err;
    }
  }

  close(): void {
    this.teardownSharedSocket();
  }

  private handleVersionCheck(serverVersion?: string): void {
    if (serverVersion === BP_VERSION) {
      this.versionVerified = true;
      return;
    }
    if (!this.versionWarned) {
      this.versionWarned = true;
      process.stderr.write(
        `[browser-pilot] Notice: running daemon (${serverVersion ?? 'legacy'}) differs from client (${BP_VERSION}); run "bp daemon-stop" to upgrade when active sessions finish.\n`
      );
    }
  }

  private async recycleStaleDaemonIfIdle(): Promise<boolean> {
    try {
      const { result: pong, serverVersion } = await this.sendOverOneShotSocket<{
        pong: boolean;
        version?: string;
        openSessions?: string[];
      }>({ id: `v_${process.pid}_${this.reqCounter++}`, method: 'ping' }, 2500);
      const daemonVer = pong?.version ?? serverVersion;
      if (daemonVer === BP_VERSION) {
        this.versionVerified = true;
        return false;
      }
      const openCount = Array.isArray(pong?.openSessions) ? pong.openSessions.length : 0;
      if (openCount === 0) {
        this.teardownSharedSocket();
        await this.sendOverOneShotSocket({ id: `sd_${process.pid}_${this.reqCounter++}`, method: 'shutdown' }, 2000).catch(
          () => {}
        );
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && (await this.canConnect())) {
          await new Promise((r) => setTimeout(r, 40));
        }
        await this.ensureDaemonRunning();
        this.versionVerified = true;
        return true;
      }
      this.handleVersionCheck(daemonVer);
      return false;
    } catch {
      return false;
    }
  }

  private sendRequest<T>(
    payload: DaemonRequest,
    timeoutMs: number
  ): Promise<{ result: T; serverVersion?: string }> {
    if (this.persistent && payload.method !== 'shutdown') {
      return this.sendOverPersistentSocket<T>(payload, timeoutMs);
    }
    return this.sendOverOneShotSocket<T>(payload, timeoutMs);
  }

  private async getOrConnectSharedSocket(): Promise<net.Socket> {
    if (this.sharedSocket && !this.sharedSocket.destroyed) {
      return this.sharedSocket;
    }
    if (this.sharedConnectPromise) {
      return this.sharedConnectPromise;
    }

    this.sharedConnectPromise = new Promise<net.Socket>((resolve, reject) => {
      const sock = net.connect(this.endpoint);
      sock.setEncoding('utf8');
      sock.unref?.();

      const onError = (err: Error) => {
        this.sharedConnectPromise = undefined;
        reject(err);
      };
      sock.once('error', onError);
      sock.once('connect', () => {
        sock.removeListener('error', onError);
        this.sharedSocket = sock;
        this.sharedConnectPromise = undefined;
        this.sharedBuf = '';

        sock.on('data', (chunk: string) => {
          this.sharedBuf += chunk;
          let nl = this.sharedBuf.indexOf('\n');
          while (nl !== -1) {
            const line = this.sharedBuf.slice(0, nl).trim();
            this.sharedBuf = this.sharedBuf.slice(nl + 1);
            if (line) this.handleSharedResponseLine(line);
            nl = this.sharedBuf.indexOf('\n');
          }
        });

        sock.on('close', () => {
          if (this.sharedSocket === sock) {
            this.teardownSharedSocket(new Error('Daemon IPC socket closed'));
          }
        });

        sock.on('error', (err) => {
          if (this.sharedSocket === sock) {
            this.teardownSharedSocket(err);
          }
        });

        resolve(sock);
      });
    });

    return this.sharedConnectPromise;
  }

  private handleSharedResponseLine(line: string): void {
    let resp: DaemonResponse<any>;
    try {
      resp = JSON.parse(line) as DaemonResponse<any>;
    } catch {
      return;
    }
    const pending = this.pendingShared.get(resp.id);
    if (!pending) return;
    this.pendingShared.delete(resp.id);
    clearTimeout(pending.timer);

    if (resp.ok) {
      pending.resolve({ result: resp.result, serverVersion: resp.version });
    } else {
      pending.reject(
        new BpError((resp.error?.code as any) ?? 'CDP_ERROR', resp.error?.message ?? 'Daemon error', {
          suggestion: resp.error?.suggestion,
          details: resp.error?.details,
        })
      );
    }
  }

  private teardownSharedSocket(err?: Error): void {
    if (this.sharedSocket) {
      try {
        this.sharedSocket.destroy();
      } catch {
        // ignore
      }
      this.sharedSocket = undefined;
    }
    this.sharedConnectPromise = undefined;
    this.sharedBuf = '';
    const rejectErr = err ?? new Error('IPC socket disconnected');
    for (const [id, pending] of this.pendingShared.entries()) {
      clearTimeout(pending.timer);
      pending.reject(rejectErr);
      this.pendingShared.delete(id);
    }
  }

  private async sendOverPersistentSocket<T>(
    payload: DaemonRequest,
    timeoutMs: number
  ): Promise<{ result: T; serverVersion?: string }> {
    const sock = await this.getOrConnectSharedSocket();
    return new Promise<{ result: T; serverVersion?: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingShared.delete(payload.id);
        reject(new BpError('CDP_TIMEOUT', `Daemon IPC call "${payload.method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingShared.set(payload.id, { resolve, reject, timer });
      try {
        sock.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pendingShared.delete(payload.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendOverOneShotSocket<T>(
    payload: DaemonRequest,
    timeoutMs: number
  ): Promise<{ result: T; serverVersion?: string }> {
    return new Promise<{ result: T; serverVersion?: string }>((resolve, reject) => {
      const socket = net.connect(this.endpoint);
      socket.setEncoding('utf8');

      const timer = setTimeout(() => {
        socket.destroy();
        reject(new BpError('CDP_TIMEOUT', `Daemon IPC call "${payload.method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let buf = '';
      socket.once('connect', () => {
        socket.write(JSON.stringify(payload) + '\n');
      });

      socket.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          const line = buf.slice(0, nl);
          socket.end();
          try {
            const resp = JSON.parse(line) as DaemonResponse<T>;
            if (resp.ok) {
              resolve({ result: resp.result as T, serverVersion: resp.version });
            } else {
              reject(
                new BpError(
                  (resp.error?.code as any) ?? 'CDP_ERROR',
                  resp.error?.message ?? 'Daemon error',
                  {
                    suggestion: resp.error?.suggestion,
                    details: resp.error?.details,
                  }
                )
              );
            }
          } catch (err) {
            reject(err);
          }
        }
      });

      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private async canConnect(): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = net.connect(this.endpoint);
      sock.once('connect', () => {
        sock.end();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(false);
      });
    });
  }

  async ensureDaemonRunning(): Promise<void> {
    if (await this.canConnect()) return;

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.join(currentDir, 'daemon.js'),
      path.resolve(currentDir, '../../dist/daemon.js'),
    ];
    const daemonScript = candidates.find((c) => fs.existsSync(c));
    if (!daemonScript) {
      throw new BpError(
        'BROWSER_NOT_CONNECTED',
        `Daemon binary not found (expected dist/daemon.js). Run "npm run build" first.`
      );
    }

    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, BP_DAEMON_PIPE: this.endpoint },
    });
    child.unref();

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 45));
      if (await this.canConnect()) return;
    }

    throw new BpError('BROWSER_NOT_CONNECTED', `Failed to start background Browser-Pilot daemon at ${this.endpoint}`);
  }
}
