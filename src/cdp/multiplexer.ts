import { EventEmitter } from 'node:events';
import { BpError } from '../protocol/errors.js';
import type { CdpTransport } from './transport.js';

interface PendingCommand {
  method: string;
  sessionId?: string;
  resolve: (result: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  openerId?: string;
  browserContextId?: string;
}

export interface AttachedTargetSession {
  sessionId: string;
  targetInfo: TargetInfo;
}

/**
 * Scoped view of a flat CDP session (either a top-level Page tab or an out-of-process Iframe).
 */
export class CdpSession extends EventEmitter {
  public readonly sessionId?: string;
  public targetInfo?: TargetInfo;
  public parentSessionId?: string;
  private readonly mux: CdpMultiplexer;
  private readonly defaultContextByFrame = new Map<string, number>();

  constructor(mux: CdpMultiplexer, sessionId?: string, targetInfo?: TargetInfo, parentSessionId?: string) {
    super();
    this.setMaxListeners(100);
    this.mux = mux;
    this.sessionId = sessionId;
    this.targetInfo = targetInfo;
    this.parentSessionId = parentSessionId;

    this.on('Runtime.executionContextCreated', (params: any) => {
      const ctx = params?.context;
      const frameId = ctx?.auxData?.frameId;
      if (typeof ctx?.id === 'number' && typeof frameId === 'string' && ctx?.auxData?.isDefault) {
        this.defaultContextByFrame.set(frameId, ctx.id);
      }
    });
    this.on('Runtime.executionContextDestroyed', (params: any) => {
      const deadId = params?.executionContextId;
      if (typeof deadId !== 'number') return;
      for (const [fId, cId] of this.defaultContextByFrame.entries()) {
        if (cId === deadId) this.defaultContextByFrame.delete(fId);
      }
    });
    this.on('Runtime.executionContextsCleared', () => {
      this.defaultContextByFrame.clear();
    });
  }

  getDefaultContextId(frameId: string): number | undefined {
    return this.defaultContextByFrame.get(frameId);
  }

  send<T = any>(method: string, params?: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    return this.mux.send<T>(method, params, this.sessionId, timeoutMs);
  }
}

/**
 * Flat-session CDP Multiplexer supporting root Browser commands, multiple Page tabs,
 * and out-of-process cross-origin iframes over a single Pipe or WebSocket transport.
 */
export class CdpMultiplexer extends EventEmitter {
  private readonly transport: CdpTransport;
  public readonly isBiDi: boolean;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly sessions = new Map<string, CdpSession>();
  public readonly rootSession: CdpSession;
  private closed = false;

  constructor(transport: CdpTransport) {
    super();
    this.setMaxListeners(100);
    this.transport = transport;
    this.isBiDi = Boolean((transport as any).isBiDi);
    this.rootSession = new CdpSession(this, undefined);

    this.transport.onMessage((raw) => this.handleMessage(raw));
    this.transport.onClose((err) => this.handleTransportClose(err));
  }

  private handleMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Response to an issued command
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);

      if (msg.error) {
        entry.reject(
          new BpError(
            'CDP_ERROR',
            `CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`,
            { details: { method: entry.method, cdpError: msg.error } }
          )
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    // Protocol Event
    if (typeof msg.method === 'string') {
      const sessionId: string | undefined = msg.sessionId;
      const params = msg.params ?? {};

      // Maintain attached sessions registry automatically
      if (msg.method === 'Target.attachedToTarget' && params.sessionId) {
        const sub = this.getOrCreateSession(params.sessionId, params.targetInfo, sessionId);
        // Always release any newly attached target immediately so shared-renderer opener pages never pause
        sub.send('Runtime.runIfWaitingForDebugger').catch(() => {});
        this.emit('targetAttached', sub, Boolean(params.waitingForDebugger));
      } else if (msg.method === 'Target.detachedFromTarget' && params.sessionId) {
        const existing = this.sessions.get(params.sessionId);
        if (existing) {
          this.sessions.delete(params.sessionId);
          existing.emit('detached');
          this.emit('targetDetached', existing);
        }
      } else if (msg.method === 'Target.targetInfoChanged' && params.targetInfo) {
        for (const s of this.sessions.values()) {
          if (s.targetInfo?.targetId === params.targetInfo.targetId) {
            s.targetInfo = params.targetInfo;
          }
        }
        this.emit('targetInfoChanged', params.targetInfo as TargetInfo);
      }

      if (sessionId) {
        const targetSession = this.sessions.get(sessionId);
        if (targetSession) {
          targetSession.emit(msg.method, params);
          targetSession.emit('*', msg.method, params);
        }
      } else {
        this.rootSession.emit(msg.method, params);
        this.rootSession.emit('*', msg.method, params);
      }

      this.emit('cdpEvent', { sessionId, method: msg.method, params });
    }
  }

  private handleTransportClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const closeErr = new BpError(
      'BROWSER_NOT_CONNECTED',
      err ? `Browser connection closed with error: ${err.message}` : 'Browser connection closed'
    );
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(closeErr);
      this.pending.delete(id);
    }
    this.emit('close', err);
  }

  getOrCreateSession(sessionId: string, targetInfo?: TargetInfo, parentSessionId?: string): CdpSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = new CdpSession(this, sessionId, targetInfo, parentSessionId);
      this.sessions.set(sessionId, session);
    } else {
      if (targetInfo) session.targetInfo = targetInfo;
      if (parentSessionId) session.parentSessionId = parentSessionId;
    }
    return session;
  }

  getSession(sessionId: string): CdpSession | undefined {
    return this.sessions.get(sessionId);
  }

  getAllSessions(): CdpSession[] {
    return Array.from(this.sessions.values());
  }

  getPageSessions(): CdpSession[] {
    return Array.from(this.sessions.values()).filter((s) => s.targetInfo?.type === 'page');
  }

  getChildFrameSessions(parentSessionId?: string): CdpSession[] {
    return Array.from(this.sessions.values()).filter((s) => {
      if (s.targetInfo?.type !== 'iframe') return false;
      if (!parentSessionId) return true;
      // Include iframes explicitly attached under parentSessionId, or root-attached iframes
      // (whose exact tab ownership will be validated via resolveOopIframeOffset)
      return !s.parentSessionId || s.parentSessionId === parentSessionId;
    });
  }

  send<T = any>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 15_000
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new BpError('BROWSER_NOT_CONNECTED', 'CDP multiplexer is closed'));
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId !== undefined) payload.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BpError('CDP_TIMEOUT', `CDP command ${method} timed out after ${timeoutMs}ms`, {
            details: { method, sessionId },
          })
        );
      }, timeoutMs);

      this.pending.set(id, { method, sessionId, resolve, reject, timer });

      try {
        this.transport.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new BpError('BROWSER_NOT_CONNECTED', 'Closing CDP multiplexer'));
    }
    this.pending.clear();
    await this.transport.close();
  }
}
