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
 * + Hardened Localhost WebSocket Relay for the Chrome MV3 Extension Bridge.
 */
export class DaemonServer {
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  private lastActiveSessionId?: string;
  private ipcServer?: net.Server;
  private extRelayServer?: WebSocketServer;
  private idleTimer?: NodeJS.Timeout;
  private readonly endpoint: string;
  private readonly idleTimeoutMs: number;
  private readonly configuredExtRelayPort: number;
  private boundExtRelayPort: number;
  private hasActiveExtClient = false;
  private activeExtOrigin?: string;
  private readonly extRelayToken = process.env.BP_EXT_TOKEN || crypto.randomBytes(24).toString('hex');

  constructor(
    endpoint = getDefaultDaemonEndpoint(),
    idleTimeoutMs = 45 * 60 * 1000,
    extRelayPort = DEFAULT_EXT_RELAY_PORT
  ) {
    this.endpoint = endpoint;
    this.idleTimeoutMs = idleTimeoutMs;
    this.configuredExtRelayPort = extRelayPort;
    this.boundExtRelayPort = extRelayPort;
  }

  getExtRelayPort(): number {
    return this.boundExtRelayPort;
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

    await this.startExtensionRelay();
    this.resetIdleTimer();
    return this.endpoint;
  }

  private async startExtensionRelay(): Promise<void> {
    if (this.configuredExtRelayPort < 0) return;
    try {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: this.configuredExtRelayPort });
      let extensionSocket: import('ws').WebSocket | undefined;
      const cdpClients = new Set<import('ws').WebSocket>();

      wss.on('connection', (ws, req) => {
        const origin = req.headers.origin;
        const isBrowserExtensionOrigin = Boolean(
          origin && (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://'))
        );

        // Guard against Cross-Site WebSocket Hijacking (CSWSH) from arbitrary web tabs!
        if (origin && !isBrowserExtensionOrigin) {
          ws.close(1008, 'Forbidden origin');
          return;
        }

        const urlPath = req.url ?? '/';
        const parsedUrl = new URL(urlPath, 'http://127.0.0.1');
        const token = parsedUrl.searchParams.get('token') ?? String(req.headers['x-bp-token'] ?? '');
        const hasValidToken = Boolean(token && token === this.extRelayToken);

        if (urlPath.startsWith('/extension')) {
          // Require either a genuine browser extension Origin OR the daemon secret token.
          // Prevents unauthenticated local processes (no Origin) from hijacking extensionSocket!
          if (!isBrowserExtensionOrigin && !hasValidToken) {
            ws.close(1008, 'Unauthorized extension relay client');
            return;
          }
          // If an explicit BP_EXT_TOKEN was configured, also require token match even from extensions
          if (process.env.BP_EXT_TOKEN && !hasValidToken) {
            ws.close(1008, 'Extension relay token mismatch');
            return;
          }
          // Refuse to silently hijack an already-connected extension from a different origin
          if (
            extensionSocket &&
            extensionSocket.readyState === extensionSocket.OPEN &&
            this.activeExtOrigin &&
            origin &&
            this.activeExtOrigin !== origin
          ) {
            ws.close(1008, 'Extension relay slot already owned by another extension');
            return;
          }

          extensionSocket = ws;
          this.hasActiveExtClient = true;
          this.activeExtOrigin = origin;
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
              this.activeExtOrigin = undefined;
            }
          });
        } else if (urlPath.startsWith('/cdp')) {
          // Authenticate /cdp clients with per-daemon secret token so arbitrary local processes cannot hijack the user's bridged browser!
          if (!hasValidToken) {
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
        } else {
          ws.close(1008, 'Unknown relay endpoint');
        }
      });

      await new Promise<void>((resolve) => {
        wss.once('listening', () => {
          const addr = wss.address();
          if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
            this.boundExtRelayPort = addr.port;
          }
          resolve();
        });
        wss.once('error', () => {
          // Ignore port conflict if secondary daemon instance runs under custom pipe
          resolve();
        });
      });
      wss.on('error', () => {
        // Keep swallowing runtime socket errors cleanly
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

  private resolveTargetSessionId(requestedSid?: string): string {
    if (requestedSid && requestedSid !== '__auto__') {
      return requestedSid;
    }
    if (this.sessions.has('default')) return 'default';
    if (this.lastActiveSessionId && this.sessions.has(this.lastActiveSessionId)) {
      return this.lastActiveSessionId;
    }
    if (this.sessions.size === 1) {
      return this.sessions.keys().next().value!;
    }
    return 'default';
  }

  private requireSession(sessionId?: string): BrowserSession {
    const resolved = this.resolveTargetSessionId(sessionId);
    const s = this.sessions.get(resolved);
    if (!s) {
      throw new BpError('SESSION_NOT_FOUND', `Browser session "${resolved}" is not open.`, {
        suggestion: `Run "bp open <url>" or "bp attach --chrome" first.`,
      });
    }
    this.lastActiveSessionId = resolved;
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
    this.lastActiveSessionId = targetId;
    // Automatically purge zombie sessions if the browser window is closed manually or crashes
    session.mux.once('close', () => {
      if (this.sessions.get(targetId) === session) {
        this.sessions.delete(targetId);
        if (this.lastActiveSessionId === targetId) {
          this.lastActiveSessionId = Array.from(this.sessions.keys()).pop();
        }
      }
    });
  }

  async dispatch(req: DaemonRequest): Promise<unknown> {
    const p = (req.params ?? {}) as Record<string, any>;

    // Global lock-free daemon control methods
    if (req.method === 'ping') {
      return {
        pong: true,
        version: BP_VERSION,
        pid: process.pid,
        openSessions: Array.from(this.sessions.keys()),
        hasExtClient: this.hasActiveExtClient,
        extRelayPort: this.boundExtRelayPort,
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

    // Properly wait for ALL active session locks when closing all sessions!
    if (req.method === 'session.close' && p.all) {
      const ids = Array.from(this.sessions.keys());
      await Promise.all(
        ids.map((id) =>
          this.withSessionLock(id, async () => {
            const s = this.sessions.get(id);
            if (s) {
              await s.close().catch(() => {});
              this.sessions.delete(id);
            }
          })
        )
      );
      this.lastActiveSessionId = undefined;
      return { closed: ids };
    }

    const explicitSid = req.sessionId && req.sessionId !== '__auto__' ? req.sessionId : undefined;
    const effectiveSid =
      req.method === 'session.open' || req.method === 'session.attach'
        ? String(p.sessionId ?? explicitSid ?? 'default')
        : this.resolveTargetSessionId(req.sessionId);

    return this.withSessionLock(effectiveSid, () => this.dispatchSessionScoped(req, effectiveSid, p));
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
          this.lastActiveSessionId = targetId;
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
          telemetryIgnorePatterns: p.telemetryIgnorePatterns,
          readyTimeoutMs: p.readyTimeoutMs,
        };
        const targetId = attachParams.sessionId!;
        const existing = this.sessions.get(targetId);
        if (existing) {
          await existing.close();
          this.sessions.delete(targetId);
        }
        const extRelayUrl = this.hasActiveExtClient
          ? `ws://127.0.0.1:${this.boundExtRelayPort}/cdp?token=${this.extRelayToken}`
          : undefined;
        const attached = await BrowserSession.attach(attachParams, extRelayUrl);
        this.registerSession(targetId, attached);
        const snap = await attached.observe({ full: true });
        return { sessionId: targetId, mode: attachParams.mode, snapshot: snap };
      }

      case 'session.close': {
        const existing = this.sessions.get(sid);
        if (existing) {
          await existing.close();
          this.sessions.delete(sid);
          if (this.lastActiveSessionId === sid) {
            this.lastActiveSessionId = Array.from(this.sessions.keys()).pop();
          }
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

      case 'session.closeTab':
        return this.requireSession(sid).closeTab(p.target);

      case 'session.saveState':
        return { path: await this.requireSession(sid).saveStorageState(p.filePath ?? 'auth-state.json') };

      case 'session.loadState':
        await this.requireSession(sid).loadStorageState(p.filePath ?? 'auth-state.json');
        return { loaded: true };

      case 'session.cookies':
        return this.requireSession(sid).manageCookies(p);

      case 'session.storage':
        return this.requireSession(sid).manageStorage(p);

      case 'session.handoff':
        return this.requireSession(sid).waitForHandoff(p);

      case 'session.emulate':
        return this.requireSession(sid).emulate(p);

      case 'session.dialog':
        return this.requireSession(sid).setDialogPolicy(
          p.clear ? undefined : { action: p.action ?? 'accept', promptText: p.promptText, once: p.once }
        );

      case 'visual.saveBaseline':
        return this.requireSession(sid).saveBaseline(String(p.name ?? 'default'), {
          fullPage: Boolean(p.fullPage),
          visualRef: p.visualRef ? String(p.visualRef) : undefined,
        });

      case 'visual.diffBaseline':
        return this.requireSession(sid).diffBaseline(
          String(p.name ?? 'default'),
          p.outPath,
          Array.isArray(p.maskRefs) ? p.maskRefs.map(String) : undefined,
          {
            fullPage: Boolean(p.fullPage),
            visualRef: p.visualRef ? String(p.visualRef) : undefined,
            ignoreAntialiasing: p.ignoreAntialiasing !== false,
          }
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

      case 'telemetry.exportHar':
        return this.requireSession(sid).exportHar(String(p.outPath ?? './reports/network.har'));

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
    this.lastActiveSessionId = undefined;

    if (this.extRelayServer) {
      for (const client of this.extRelayServer.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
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
