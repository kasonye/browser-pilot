import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { BpError } from '../protocol/errors.js';
import type {
  ActionCommand,
  AssertOptions,
  DaemonRequest,
  DaemonResponse,
  SessionAttachParams,
  SessionOpenParams,
} from '../protocol/ipc.js';
import type { SnapshotOptions } from '../protocol/snapshot.js';
import { BP_VERSION } from '../protocol/version.js';
import { BrowserSession } from './session.js';

export function getDefaultDaemonEndpoint(): string {
  if (process.env.BP_DAEMON_PIPE) return process.env.BP_DAEMON_PIPE;
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\browser-pilot-daemon-v1';
  }
  const username = os.userInfo().username.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(os.tmpdir(), `browser-pilot-${username}-v1.sock`);
}

export const DEFAULT_EXT_RELAY_PORT = Number(process.env.BP_EXT_PORT ?? 19222);

/**
 * Persistent Sub-2ms Named Pipe / Unix Domain Socket Daemon Server
 * + Localhost WebSocket Relay for the Chrome MV3 Extension Bridge.
 */
export class DaemonServer {
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  private ipcServer?: net.Server;
  private extRelayServer?: WebSocketServer;
  private idleTimer?: NodeJS.Timeout;
  private readonly endpoint: string;
  private readonly idleTimeoutMs: number;
  private hasActiveExtClient = false;
  private readonly extRelayToken = crypto.randomBytes(24).toString('hex');

  constructor(endpoint = getDefaultDaemonEndpoint(), idleTimeoutMs = 45 * 60 * 1000) {
    this.endpoint = endpoint;
    this.idleTimeoutMs = idleTimeoutMs;
  }

  async start(): Promise<string> {
    if (process.platform !== 'win32' && fs.existsSync(this.endpoint)) {
      // Probe if existing socket is stale before unlinking
      const alive = await this.probeSocketAlive(this.endpoint);
      if (!alive) {
        try {
          fs.unlinkSync(this.endpoint);
        } catch {
          // ignore
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      const srv = net.createServer((socket) => this.handleClientSocket(socket));
      srv.once('error', reject);
      srv.listen(this.endpoint, () => {
        srv.removeListener('error', reject);
        this.ipcServer = srv;
        resolve();
      });
    });

    this.startExtensionRelay();
    this.resetIdleTimer();
    return this.endpoint;
  }

  private startExtensionRelay(): void {
    try {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: DEFAULT_EXT_RELAY_PORT });
      let extensionSocket: import('ws').WebSocket | undefined;
      const cdpClients = new Set<import('ws').WebSocket>();

      wss.on('connection', (ws, req) => {
        // Guard against Cross-Site WebSocket Hijacking (CSWSH) from arbitrary web tabs!
        // Only allow browser extensions (chrome-extension://, moz-extension://) or local non-browser clients (no Origin).
        const origin = req.headers.origin;
        if (
          origin &&
          !origin.startsWith('chrome-extension://') &&
          !origin.startsWith('moz-extension://')
        ) {
          ws.close(1008, 'Forbidden origin');
          return;
        }

        const urlPath = req.url ?? '/';
        if (urlPath.startsWith('/extension')) {
          extensionSocket = ws;
          this.hasActiveExtClient = true;
          ws.on('message', (data) => {
            const text = typeof data === 'string' ? data : data.toString('utf8');
            if (text === '{"type":"bp-ping"}') {
              if (ws.readyState === ws.OPEN) ws.send('{"type":"bp-pong"}');
              return;
            }
            for (const client of cdpClients) {
              if (client.readyState === client.OPEN) client.send(text);
            }
          });
          ws.on('close', () => {
            if (extensionSocket === ws) {
              extensionSocket = undefined;
              this.hasActiveExtClient = false;
            }
          });
        } else if (urlPath.startsWith('/cdp')) {
          // Authenticate /cdp clients with per-daemon secret token so arbitrary local processes cannot hijack the user's bridged browser!
          const parsedUrl = new URL(urlPath, 'http://127.0.0.1');
          const token = parsedUrl.searchParams.get('token') ?? String(req.headers['x-bp-token'] ?? '');
          if (token !== this.extRelayToken) {
            ws.close(1008, 'Unauthorized relay token');
            return;
          }
          cdpClients.add(ws);
          ws.on('message', (data) => {
            const text = typeof data === 'string' ? data : data.toString('utf8');
            if (extensionSocket && extensionSocket.readyState === extensionSocket.OPEN) {
              extensionSocket.send(text);
            }
          });
          ws.on('close', () => cdpClients.delete(ws));
        }
      });

      wss.on('error', () => {
        // Ignore port conflict if secondary daemon instance runs under custom pipe
      });
      this.extRelayServer = wss;
    } catch {
      // Non-fatal if extension relay port is unavailable
    }
  }

  private probeSocketAlive(sockPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      const s = net.connect(sockPath);
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => resolve(false));
    });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.sessions.size === 0) {
        void this.stop().then(() => process.exit(0));
      } else {
        this.resetIdleTimer();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private handleClientSocket(socket: net.Socket): void {
    let buffer = '';
    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) {
          void this.processLine(socket, line);
        }
        nl = buffer.indexOf('\n');
      }
    });

    socket.on('error', () => {
      // client disconnected abruptly
    });
  }

  private async processLine(socket: net.Socket, line: string): Promise<void> {
    this.resetIdleTimer();
    let req: DaemonRequest;
    try {
      req = JSON.parse(line) as DaemonRequest;
    } catch {
      return;
    }

    let response: DaemonResponse;
    try {
      const result = await this.dispatch(req);
      response = { id: req.id, ok: true, version: BP_VERSION, result };
    } catch (err) {
      if (err instanceof BpError) {
        response = {
          id: req.id,
          ok: false,
          version: BP_VERSION,
          error: {
            code: err.code,
            message: err.message,
            suggestion: err.suggestion,
            details: err.details,
          },
        };
      } else {
        response = {
          id: req.id,
          ok: false,
          version: BP_VERSION,
          error: {
            code: 'CDP_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    if (!socket.destroyed) {
      socket.write(JSON.stringify(response) + '\n');
    }
  }

  private requireSession(sessionId = 'default'): BrowserSession {
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new BpError('SESSION_NOT_FOUND', `Browser session "${sessionId}" is not open.`, {
        suggestion: `Run "bp open <url>" or "bp attach --chrome" first.`,
      });
    }
    return s;
  }

  private withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tracked = next.finally(() => {
      if (this.sessionLocks.get(sessionId) === tracked) {
        this.sessionLocks.delete(sessionId);
      }
    });
    this.sessionLocks.set(sessionId, tracked);
    return next;
  }

  private registerSession(targetId: string, session: BrowserSession): void {
    this.sessions.set(targetId, session);
    // Automatically purge zombie sessions if the browser window is closed manually or crashes
    session.mux.once('close', () => {
      if (this.sessions.get(targetId) === session) {
        this.sessions.delete(targetId);
      }
    });
  }

  async dispatch(req: DaemonRequest): Promise<unknown> {
    const sid = req.sessionId ?? 'default';
    const p = (req.params ?? {}) as Record<string, any>;

    // Global lock-free daemon control methods
    if (req.method === 'ping') {
      return {
        pong: true,
        version: BP_VERSION,
        pid: process.pid,
        openSessions: Array.from(this.sessions.keys()),
      };
    }
    if (req.method === 'shutdown') {
      setTimeout(() => {
        void this.stop().then(() => process.exit(0));
      }, 30);
      return { shuttingDown: true };
    }
    if (req.method === 'session.list') {
      return Array.from(this.sessions.values()).map((s) => ({
        sessionId: s.id,
        mode: s.mode,
        role: s.role,
        tabs: s.listTabs(),
      }));
    }

    const effectiveSid =
      req.method === 'session.open' || req.method === 'session.attach'
        ? String(p.sessionId ?? sid)
        : sid;

    return this.withSessionLock(effectiveSid, () => this.dispatchSessionScoped(req, sid, p));
  }

  private async dispatchSessionScoped(
    req: DaemonRequest,
    sid: string,
    p: Record<string, any>
  ): Promise<unknown> {
    switch (req.method) {
      case 'session.open': {
        const openParams: SessionOpenParams = { ...p, sessionId: p.sessionId ?? sid };
        const targetId = openParams.sessionId!;
        const existing = this.sessions.get(targetId);
        if (existing) {
          if (openParams.url) {
            const r = await existing.act({ op: 'goto', value: openParams.url, expectEffect: false });
            return { sessionId: targetId, reused: true, snapshot: r.snapshot };
          }
          const snap = await existing.observe({ full: true });
          return { sessionId: targetId, reused: true, snapshot: snap };
        }
        const created = await BrowserSession.launch(openParams);
        this.registerSession(targetId, created);
        const snap = await created.observe({ full: true });
        return { sessionId: targetId, reused: false, snapshot: snap };
      }

      case 'session.attach': {
        const attachParams: SessionAttachParams = {
          mode: p.mode ?? 'chrome-auto',
          cdpUrl: p.cdpUrl,
          targetUrlFilter: p.targetUrlFilter,
          sessionId: p.sessionId ?? sid,
          pace: p.pace,
          softErrorRules: p.softErrorRules,
        };
        const targetId = attachParams.sessionId!;
        const existing = this.sessions.get(targetId);
        if (existing) {
          await existing.close();
          this.sessions.delete(targetId);
        }
        const extRelayUrl = this.hasActiveExtClient
          ? `ws://127.0.0.1:${DEFAULT_EXT_RELAY_PORT}/cdp?token=${this.extRelayToken}`
          : undefined;
        const attached = await BrowserSession.attach(attachParams, extRelayUrl);
        this.registerSession(targetId, attached);
        const snap = await attached.observe({ full: true });
        return { sessionId: targetId, mode: attachParams.mode, snapshot: snap };
      }

      case 'session.close': {
        if (p.all) {
          const ids = Array.from(this.sessions.keys());
          for (const s of this.sessions.values()) {
            await s.close().catch(() => {});
          }
          this.sessions.clear();
          return { closed: ids };
        }
        const existing = this.sessions.get(sid);
        if (existing) {
          await existing.close();
          this.sessions.delete(sid);
          return { closed: [sid] };
        }
        return { closed: [] };
      }

      case 'session.tabs':
        return this.requireSession(sid).listTabs();

      case 'session.switchTab':
        return this.requireSession(sid).switchTab(p.target);

      case 'session.newTab':
        return this.requireSession(sid).newTab(p.url);

      case 'session.saveState':
        return { path: await this.requireSession(sid).saveStorageState(p.filePath ?? 'auth-state.json') };

      case 'session.loadState':
        await this.requireSession(sid).loadStorageState(p.filePath ?? 'auth-state.json');
        return { loaded: true };

      case 'session.emulate':
        return this.requireSession(sid).emulate(p);

      case 'session.dialog':
        return this.requireSession(sid).setDialogPolicy(
          p.clear ? undefined : { action: p.action ?? 'accept', promptText: p.promptText, once: p.once }
        );

      case 'visual.saveBaseline':
        return this.requireSession(sid).saveBaseline(String(p.name ?? 'default'));

      case 'visual.diffBaseline':
        return this.requireSession(sid).diffBaseline(
          String(p.name ?? 'default'),
          p.outPath,
          Array.isArray(p.maskRefs) ? p.maskRefs.map(String) : undefined
        );

      case 'observe':
        return this.requireSession(sid).observe(p as SnapshotOptions);

      case 'act':
        return this.requireSession(sid).act(p.command as ActionCommand, Boolean(p.recordScreenshot));

      case 'batch':
        return this.requireSession(sid).batch(p.steps as ActionCommand[]);

      case 'assert':
        return this.requireSession(sid).assert(p as AssertOptions);

      case 'network.mock':
        return this.requireSession(sid).addMock(p as any);

      case 'network.unmock':
        return { removed: await this.requireSession(sid).removeMocks(p.idOrAll) };

      case 'network.mocks':
        return this.requireSession(sid).listMocks();

      case 'telemetry.inspect':
        return this.requireSession(sid).inspectNetwork({
          last: p.last,
          reqId: p.reqId,
          anomaliesOnly: p.anomaliesOnly,
        });

      case 'telemetry.console':
        return this.requireSession(sid).inspectConsole({
          last: p.last,
          level: p.level,
        });

      case 'telemetry.ws':
        return this.requireSession(sid).inspectWebSockets({
          last: p.last,
          urlFilter: p.urlFilter,
        });

      case 'telemetry.clear':
        this.requireSession(sid).telemetry.clear();
        return { cleared: true };

      case 'report.export':
        return this.requireSession(sid).exportReport({
          htmlPath: p.htmlPath,
          specPath: p.specPath,
        });

      default:
        throw new BpError('INVALID_PARAMS', `Unknown daemon method: ${String(req.method)}`);
    }
  }

  async stop(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const s of this.sessions.values()) {
      await s.close().catch(() => {});
    }
    this.sessions.clear();

    if (this.extRelayServer) {
      await new Promise<void>((r) => this.extRelayServer!.close(() => r()));
      this.extRelayServer = undefined;
    }

    if (this.ipcServer) {
      await new Promise<void>((r) => this.ipcServer!.close(() => r()));
      this.ipcServer = undefined;
    }

    if (process.platform !== 'win32' && fs.existsSync(this.endpoint)) {
      try {
        fs.unlinkSync(this.endpoint);
      } catch {
        // ignore
      }
    }
  }
}
