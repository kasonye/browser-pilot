import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BpError } from '../protocol/errors.js';
import type { DaemonMethod, DaemonRequest, DaemonResponse } from '../protocol/ipc.js';
import { BP_VERSION } from '../protocol/version.js';
import { getDefaultDaemonEndpoint } from './server.js';

/**
 * Sub-2ms Named Pipe / Unix Socket IPC Client with automatic detached daemon startup
 * and version-parity self-healing on stale idle daemons.
 */
export class DaemonClient {
  private readonly endpoint: string;
  private reqCounter = 1;
  private versionVerified = false;
  private versionWarned = false;

  constructor(endpoint = getDefaultDaemonEndpoint()) {
    this.endpoint = endpoint;
  }

  async call<T = any>(
    method: DaemonMethod,
    params?: Record<string, unknown>,
    sessionId = 'default',
    timeoutMs = 45_000
  ): Promise<T> {
    // Before launching/attaching a brand-new session, verify no stale idle daemon from an older version is lingering
    if (!this.versionVerified && (method === 'session.open' || method === 'session.attach')) {
      await this.recycleStaleDaemonIfIdle();
    }

    const id = `r_${process.pid}_${this.reqCounter++}`;
    const payload: DaemonRequest = { id, method, sessionId, params };

    // Fast path: connect directly without a separate pre-flight probe socket (saves 1 socket handshake per RPC!)
    try {
      const { result, serverVersion } = await this.sendOverSocket<T>(payload, timeoutMs);
      this.handleVersionCheck(serverVersion);
      return result;
    } catch (err: any) {
      const code = err?.code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE') {
        await this.ensureDaemonRunning();
        const { result, serverVersion } = await this.sendOverSocket<T>(payload, timeoutMs);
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
        const { result, serverVersion } = await this.sendOverSocket<T>(payload, timeoutMs);
        this.handleVersionCheck(serverVersion);
        return result;
      }
      throw err;
    }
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
      const { result: pong, serverVersion } = await this.sendOverSocket<{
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
        await this.sendOverSocket({ id: `sd_${process.pid}_${this.reqCounter++}`, method: 'shutdown' }, 2000).catch(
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

  private sendOverSocket<T>(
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
