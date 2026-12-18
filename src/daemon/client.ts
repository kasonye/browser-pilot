import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BpError } from '../protocol/errors.js';
import type { DaemonMethod, DaemonRequest, DaemonResponse } from '../protocol/ipc.js';
import { getDefaultDaemonEndpoint } from './server.js';

/**
 * Sub-2ms Named Pipe / Unix Socket IPC Client with automatic detached daemon startup.
 */
export class DaemonClient {
  private readonly endpoint: string;
  private reqCounter = 1;

  constructor(endpoint = getDefaultDaemonEndpoint()) {
    this.endpoint = endpoint;
  }

  async call<T = any>(
    method: DaemonMethod,
    params?: Record<string, unknown>,
    sessionId = 'default',
    timeoutMs = 45_000
  ): Promise<T> {
    const id = `r_${process.pid}_${this.reqCounter++}`;
    const payload: DaemonRequest = { id, method, sessionId, params };

    // Fast path: connect directly without a separate pre-flight probe socket (saves 1 socket handshake per RPC!)
    try {
      return await this.sendOverSocket<T>(payload, timeoutMs);
    } catch (err: any) {
      const code = err?.code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE') {
        await this.ensureDaemonRunning();
        return this.sendOverSocket<T>(payload, timeoutMs);
      }
      throw err;
    }
  }

  private sendOverSocket<T>(payload: DaemonRequest, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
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
              resolve(resp.result as T);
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
