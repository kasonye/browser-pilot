import fs from 'node:fs';
import path from 'node:path';
import type { CdpSession } from '../cdp/multiplexer.js';
import type {
  ConsoleAnomaly,
  ConsoleLogEntry,
  DialogPolicy,
  NetworkAnomaly,
  NetworkRecord,
  SoftErrorRuleConfig,
  TelemetryDelta,
  WebSocketFrameEntry,
} from '../protocol/ipc.js';
import { BP_VERSION } from '../protocol/version.js';

const DEFAULT_SUCCESS_CODES = new Set<string | number>([
  0,
  200,
  201,
  204,
  '0',
  '200',
  '0000',
  '00000',
  'OK',
  'ok',
  'SUCCESS',
  'success',
]);

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
]);

const SPECIFIC_ERROR_CODE_KEYS = new Set(['errcode', 'errorcode', 'retcode', 'error_code', 'err_code']);

const SENSITIVE_BODY_KEY_REGEX =
  /^(?:password|passwd|pwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|api_?key|authorization|credit_?card|card_?number|cvv|cvc|ssn|pin)$/i;

function redactJsonValueRecursive(val: unknown, depth = 0): unknown {
  if (depth > 8 || val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map((item) => redactJsonValueRecursive(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_BODY_KEY_REGEX.test(k) && v !== null && v !== undefined && v !== '') {
        out[k] = typeof v === 'string' ? redactHeaderValue(v) : '***';
      } else {
        out[k] = redactJsonValueRecursive(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

/**
 * Redacts sensitive fields (passwords, tokens, API keys, secrets) from JSON and URL-encoded
 * request/response bodies before storing or returning them in telemetry / HAR / HTML reports.
 */
export function redactSensitiveBody(body?: string): string | undefined {
  if (!body) return body;
  const trimmed = body.trim();
  if (!trimmed) return body;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(redactJsonValueRecursive(parsed));
    } catch {
      // Fall through to regex redaction for truncated/malformed JSON
    }
  }

  // Handle application/x-www-form-urlencoded (e.g. username=alice&password=secret123)
  if (trimmed.includes('=') && !trimmed.includes('\n')) {
    const parts = trimmed.split('&');
    let mutated = false;
    const redactedParts = parts.map((part) => {
      const eq = part.indexOf('=');
      if (eq <= 0) return part;
      const rawKey = part.slice(0, eq).replace(/\+/g, ' ');
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        // Malformed percent encoding (e.g. "100%foo=bar") must never throw!
      }
      if (SENSITIVE_BODY_KEY_REGEX.test(key)) {
        mutated = true;
        return `${part.slice(0, eq)}=***`;
      }
      return part;
    });
    if (mutated) return redactedParts.join('&');
  }

  return body;
}

export function redactHeaderValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx > 0 && spaceIdx <= 12) {
    const scheme = trimmed.slice(0, spaceIdx);
    const token = trimmed.slice(spaceIdx + 1).trim();
    if (token.length <= 8) return `${scheme} ***`;
    return `${scheme} ***${token.slice(-4)}`;
  }
  if (trimmed.length <= 8) return '***';
  return `***${trimmed.slice(-4)}`;
}

export function redactHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER_KEYS.has(k.toLowerCase()) ? redactHeaderValue(String(v)) : String(v);
  }
  return out;
}

function compilePatternMatcher(pattern: string): (url: string) => boolean {
  if (pattern === '*' || pattern === '**') return () => true;
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const re = new RegExp(`^${escaped}$`, 'i');
    return (url: string) => re.test(url);
  }
  return (url: string) => url.includes(pattern);
}

export interface TelemetryCheckpoint {
  reqSeq: number;
  consoleSeq: number;
  downloadSeq: number;
  timestamp: number;
}

interface SequencedNetworkEntry {
  seq: number;
  reqId: string;
}

interface SequencedConsoleAnomaly extends ConsoleAnomaly {
  seq: number;
}

interface SequencedDownload {
  seq: number;
  guid: string;
  suggestedFilename: string;
  state: string;
  filePath?: string;
}

/**
 * Full-Stack QA Telemetry Engine:
 * Passively intercepts Network (XHR/Fetch/Document), JSON Soft-Errors (HTTP 200 + error payload
 * & GraphQL errors[]), Console Logs/Errors, Uncaught Exceptions, WebSocket frames, JS Dialogs,
 * File Downloads, and HAR 1.2 export — using monotonic sequence checkpoints immune to ring-buffer eviction.
 */
export class TelemetryMonitor {
  private readonly requests = new Map<string, NetworkRecord>();
  private readonly orderedReqEntries: SequencedNetworkEntry[] = [];
  private readonly consoleAnomalies: SequencedConsoleAnomaly[] = [];
  private readonly consoleLogs: ConsoleLogEntry[] = [];
  private readonly wsUrls = new Map<string, string>();
  private readonly wsFrames: WebSocketFrameEntry[] = [];
  private readonly downloads: SequencedDownload[] = [];
  private readonly pendingBodyInspections = new Set<Promise<void>>();
  private readonly boundSessions = new WeakSet<CdpSession>();
  private softErrorConfig: Required<SoftErrorRuleConfig>;
  private readonly ignoreMatchers: Array<(text: string) => boolean>;
  private dialogPolicy?: DialogPolicy;
  public lastDialogText?: string;

  private nextReqSeq = 1;
  private nextConsoleSeq = 1;
  private nextLogSeq = 1;
  private nextDownloadSeq = 1;
  private nextWsSeq = 1;
  private readonly redirectCounts = new Map<string, number>();

  setDialogPolicy(policy?: DialogPolicy): void {
    this.dialogPolicy = policy;
  }

  getDialogPolicy(): DialogPolicy | undefined {
    return this.dialogPolicy;
  }

  constructor(softErrorRules?: SoftErrorRuleConfig, ignorePatterns?: string[]) {
    this.softErrorConfig = {
      enabled: softErrorRules?.enabled ?? true,
      codeFields: softErrorRules?.codeFields ?? ['code', 'errCode', 'errorCode', 'retCode'],
      successCodes: softErrorRules?.successCodes ?? Array.from(DEFAULT_SUCCESS_CODES),
      successFlagFields: softErrorRules?.successFlagFields ?? ['success', 'ok'],
      messageFields: softErrorRules?.messageFields ?? ['message', 'msg', 'error', 'errMsg', 'detail'],
    };
    this.ignoreMatchers = (ignorePatterns ?? []).filter(Boolean).map(compilePatternMatcher);
  }

  private isIgnored(textOrUrl: string): boolean {
    if (this.ignoreMatchers.length === 0) return false;
    return this.ignoreMatchers.some((fn) => fn(textOrUrl));
  }

  private pushConsoleLog(entry: Omit<ConsoleLogEntry, 'seq'>): void {
    this.consoleLogs.push({ seq: this.nextLogSeq++, ...entry });
    if (this.consoleLogs.length > 300) {
      this.consoleLogs.shift();
    }
  }

  private pushConsoleAnomaly(anomaly: ConsoleAnomaly): void {
    if (anomaly.level !== 'dialog' && (this.isIgnored(anomaly.text) || (anomaly.url && this.isIgnored(anomaly.url)))) {
      return;
    }
    this.consoleAnomalies.push({ seq: this.nextConsoleSeq++, ...anomaly });
    if (this.consoleAnomalies.length > 300) {
      this.consoleAnomalies.shift();
    }
  }

  private pushWsFrame(entry: Omit<WebSocketFrameEntry, 'seq'>): void {
    this.wsFrames.push({ seq: this.nextWsSeq++, ...entry });
    if (this.wsFrames.length > 200) {
      this.wsFrames.shift();
    }
  }

  attachRootSession(rootSession: CdpSession, downloadDir?: string): void {
    if (this.boundSessions.has(rootSession)) return;
    this.boundSessions.add(rootSession);

    rootSession.on('Browser.downloadWillBegin', (params: any) => {
      if (params.guid && this.downloads.some((d) => d.guid === params.guid)) return;
      this.downloads.push({
        seq: this.nextDownloadSeq++,
        guid: params.guid,
        suggestedFilename: params.suggestedFilename ?? 'download',
        state: 'inProgress',
        filePath: downloadDir ? path.join(downloadDir, params.suggestedFilename ?? '') : undefined,
      });
    });

    rootSession.on('Browser.downloadProgress', (params: any) => {
      const found = this.downloads.find((d) => d.guid === params.guid);
      if (found && params.state) {
        if (params.state === 'completed' && downloadDir && params.guid) {
          const guidFile = path.join(downloadDir, String(params.guid));
          const finalFile = path.join(downloadDir, found.suggestedFilename);
          try {
            if (fs.existsSync(guidFile)) {
              fs.renameSync(guidFile, finalFile);
              found.filePath = finalFile;
            }
          } catch {
            try {
              fs.copyFileSync(guidFile, finalFile);
              found.filePath = finalFile;
            } catch {
              found.filePath = guidFile;
            }
          }
        }
        found.state = params.state;
      }
    });
  }

  attachSession(session: CdpSession, downloadDir?: string): void {
    if (this.boundSessions.has(session)) return;
    this.boundSessions.add(session);

    session.on('Network.requestWillBeSent', (params: any) => {
      const reqId: string = params.requestId;
      const url: string = params.request?.url ?? '';
      if (url.startsWith('data:')) return;

      // Preserve prior redirect hop under a distinct archived key instead of clobbering!
      const existing = this.requests.get(reqId);
      if (existing) {
        const hop = (this.redirectCounts.get(reqId) ?? 0) + 1;
        this.redirectCounts.set(reqId, hop);
        const archivedId = `${reqId}#r${hop}`;
        if (params.redirectResponse?.status) {
          existing.status = params.redirectResponse.status;
          existing.endTime = Date.now();
          existing.durationMs = existing.endTime - existing.startTime;
        }
        existing.reqId = archivedId;
        this.requests.set(archivedId, existing);
        for (let i = this.orderedReqEntries.length - 1; i >= 0; i--) {
          if (this.orderedReqEntries[i].reqId === reqId) {
            this.orderedReqEntries[i].reqId = archivedId;
            break;
          }
        }
      }

      const resourceType: string = params.type ?? 'Other';
      const rawHeaders: Record<string, string> = params.request?.headers ?? {};
      const acceptHeader = (rawHeaders['Accept'] ?? rawHeaders['accept'] ?? '').toLowerCase();
      const isStreaming =
        resourceType === 'EventSource' ||
        resourceType === 'WebSocket' ||
        acceptHeader.includes('text/event-stream');

      const rec: NetworkRecord = {
        reqId,
        method: params.request?.method ?? 'GET',
        url,
        resourceType,
        startTime: Date.now(),
        requestHeaders: redactHeaders(rawHeaders),
        requestBody: redactSensitiveBody(params.request?.postData),
        isStreaming,
      };
      this.requests.set(reqId, rec);
      this.orderedReqEntries.push({ seq: this.nextReqSeq++, reqId });
      if (this.orderedReqEntries.length > 500) {
        const oldest = this.orderedReqEntries.shift();
        if (oldest) {
          this.requests.delete(oldest.reqId);
          this.redirectCounts.delete(oldest.reqId);
        }
      }
    });

    session.on('Network.responseReceived', (params: any) => {
      const rec = this.requests.get(params.requestId);
      if (!rec) return;
      rec.status = params.response?.status;
      const mime = String(params.response?.mimeType ?? '');
      rec.mimeType = mime;
      if (params.response?.headers && typeof params.response.headers === 'object') {
        rec.responseHeaders = redactHeaders(params.response.headers as Record<string, string>);
      }
      if (mime.includes('text/event-stream')) {
        rec.isStreaming = true;
      }
    });

    session.on('Network.loadingFinished', (params: any) => {
      const rec = this.requests.get(params.requestId);
      if (!rec) return;
      rec.endTime = Date.now();
      rec.durationMs = rec.endTime - rec.startTime;

      const status = rec.status ?? 200;
      const isApiLike =
        rec.resourceType === 'XHR' ||
        rec.resourceType === 'Fetch' ||
        (rec.mimeType ?? '').includes('json');

      if (status >= 400 || (this.softErrorConfig.enabled && isApiLike && !rec.isStreaming)) {
        const inspectTask = this.inspectResponseBody(session, rec).finally(() => {
          this.pendingBodyInspections.delete(inspectTask);
        });
        this.pendingBodyInspections.add(inspectTask);
      }
    });

    session.on('Network.loadingFailed', (params: any) => {
      const rec = this.requests.get(params.requestId);
      if (!rec) return;
      rec.endTime = Date.now();
      rec.durationMs = rec.endTime - rec.startTime;
      if (params.canceled && rec.isStreaming) return;
      if (params.errorText === 'net::ERR_ABORTED' && rec.isStreaming) return;
      if (this.isIgnored(rec.url)) return;

      rec.failedText = params.errorText ?? 'Network Failure';
      rec.anomaly = {
        reqId: rec.reqId,
        method: rec.method,
        url: rec.url,
        status: 0,
        durationMs: rec.durationMs,
        kind: 'network_fail',
        summary: `${rec.method} ${this.shortUrl(rec.url)} -> FAILED (${rec.failedText})`,
        requestBodyPreview: rec.requestBody?.slice(0, 300),
      };
    });

    // Passive WebSocket frame telemetry for real-time SPA debugging
    session.on('Network.webSocketCreated', (params: any) => {
      if (params.requestId && params.url) {
        this.wsUrls.set(String(params.requestId), String(params.url));
      }
    });

    session.on('Network.webSocketFrameReceived', (params: any) => {
      const reqId = String(params.requestId ?? '');
      const payload = String(params.response?.payloadData ?? '').slice(0, 500);
      this.pushWsFrame({
        timestamp: Date.now(),
        requestId: reqId,
        url: this.wsUrls.get(reqId) ?? '',
        direction: 'received',
        payloadPreview: payload,
      });
    });

    session.on('Network.webSocketFrameSent', (params: any) => {
      const reqId = String(params.requestId ?? '');
      const payload = String(params.response?.payloadData ?? '').slice(0, 500);
      this.pushWsFrame({
        timestamp: Date.now(),
        requestId: reqId,
        url: this.wsUrls.get(reqId) ?? '',
        direction: 'sent',
        payloadPreview: payload,
      });
    });

    session.on('Runtime.consoleAPICalled', (params: any) => {
      const rawType: string = params.type ?? 'log';
      const text = (params.args ?? [])
        .map((a: any) => a.value ?? a.description ?? '')
        .filter((s: unknown) => s !== '' && s !== undefined && s !== null)
        .join(' ')
        .slice(0, 500);
      if (!text) return;
      if (text.includes('favicon.ico')) return;

      const frame = params.stackTrace?.callFrames?.[0];
      const mappedLevel: ConsoleLogEntry['level'] =
        rawType === 'warning'
          ? 'warn'
          : rawType === 'error' ||
              rawType === 'warn' ||
              rawType === 'info' ||
              rawType === 'debug' ||
              rawType === 'assert'
            ? rawType
            : 'log';

      this.pushConsoleLog({
        timestamp: Date.now(),
        level: mappedLevel,
        text,
        url: frame?.url,
        lineNumber: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : undefined,
      });

      if (rawType !== 'error' && rawType !== 'assert') return;

      this.pushConsoleAnomaly({
        timestamp: Date.now(),
        level: 'error',
        text,
        url: frame?.url,
      });
    });

    session.on('Runtime.exceptionThrown', (params: any) => {
      const details = params.exceptionDetails;
      const desc =
        details?.exception?.description ?? details?.text ?? 'Uncaught JavaScript Exception';
      const text = String(desc).slice(0, 600);
      this.pushConsoleLog({
        timestamp: Date.now(),
        level: 'uncaught',
        text,
        url: details?.url,
        lineNumber: typeof details?.lineNumber === 'number' ? details.lineNumber + 1 : undefined,
      });
      this.pushConsoleAnomaly({
        timestamp: Date.now(),
        level: 'uncaught',
        text,
        url: details?.url,
      });
    });

    // Auto-handle blocking JS alert/confirm/prompt dialogs according to active DialogPolicy!
    session.on('Page.javascriptDialogOpening', (params: any) => {
      const policy = this.dialogPolicy;
      const shouldAccept = policy ? policy.action === 'accept' : true;
      const promptValue =
        policy?.promptText !== undefined ? policy.promptText : params.defaultPrompt;

      if (policy && policy.once !== false) {
        this.dialogPolicy = undefined;
      }

      const dialogMsg = `[${params.type}:${shouldAccept ? 'accepted' : 'dismissed'}] ${params.message ?? ''}`;
      this.lastDialogText = dialogMsg;
      this.pushConsoleLog({
        timestamp: Date.now(),
        level: 'dialog',
        text: dialogMsg,
      });
      this.pushConsoleAnomaly({
        timestamp: Date.now(),
        level: 'dialog',
        text: dialogMsg,
      });
      session
        .send('Page.handleJavaScriptDialog', {
          accept: shouldAccept,
          ...(params.type === 'prompt' && promptValue !== undefined
            ? { promptText: promptValue }
            : {}),
        })
        .catch(() => {});
    });

    session.on('Page.downloadWillBegin', (params: any) => {
      if (params.guid && this.downloads.some((d) => d.guid === params.guid)) return;
      this.downloads.push({
        seq: this.nextDownloadSeq++,
        guid: params.guid,
        suggestedFilename: params.suggestedFilename ?? 'download',
        state: 'inProgress',
        filePath: downloadDir ? path.join(downloadDir, params.suggestedFilename ?? '') : undefined,
      });
    });

    session.on('Page.downloadProgress', (params: any) => {
      const found = this.downloads.find((d) => d.guid === params.guid);
      if (found && params.state) {
        found.state = params.state;
      }
    });
  }

  /**
   * Evaluates a parsed HTTP 2xx JSON payload against Soft-API Error rules (including GraphQL errors[])
   * while preventing false positives on normal entity DTOs such as { code: "USD", rate: 7.8 }.
   */
  public evaluateSoftErrorPayload(bodyText: string): { isSoftErr: boolean; errDetail: string; message: string } {
    if (!bodyText || !bodyText.trimStart().startsWith('{')) {
      return { isSoftErr: false, errDetail: '', message: '' };
    }

    let parsed: Record<string, any>;
    try {
      const raw = JSON.parse(bodyText);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { isSoftErr: false, errDetail: '', message: '' };
      }
      parsed = raw;
    } catch {
      return { isSoftErr: false, errDetail: '', message: '' };
    }

    let msgStr = '';
    for (const msgKey of this.softErrorConfig.messageFields) {
      const candidate = parsed[msgKey];
      if (typeof candidate === 'string' && candidate.trim()) {
        msgStr = candidate.trim();
        break;
      }
      if (candidate && typeof candidate === 'object' && typeof candidate.message === 'string' && candidate.message.trim()) {
        msgStr = candidate.message.trim();
        break;
      }
    }

    // 1. Explicit boolean failure flag: { success: false } / { ok: false }
    for (const flagKey of this.softErrorConfig.successFlagFields) {
      if (flagKey in parsed && parsed[flagKey] === false) {
        return { isSoftErr: true, errDetail: `${flagKey}=false`, message: msgStr };
      }
    }

    // 2. GraphQL errors array: { data: null, errors: [{ message: "..." }] }
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const firstErr = parsed.errors[0];
      const gqlMsg =
        typeof firstErr === 'string'
          ? firstErr
          : typeof firstErr?.message === 'string'
            ? firstErr.message
            : JSON.stringify(firstErr).slice(0, 120);
      return {
        isSoftErr: true,
        errDetail: `errors[${parsed.errors.length}]`,
        message: gqlMsg || msgStr,
      };
    }

    // 3. Business error code fields (disambiguate generic `code` on entity DTOs like { code: "USD" })
    const allowedSet = new Set(this.softErrorConfig.successCodes);
    for (const codeKey of this.softErrorConfig.codeFields) {
      if (codeKey in parsed && parsed[codeKey] !== null && parsed[codeKey] !== undefined) {
        const val = parsed[codeKey];
        if ((typeof val === 'number' || typeof val === 'string') && !allowedSet.has(val)) {
          const isExplicitErrKey = SPECIFIC_ERROR_CODE_KEYS.has(codeKey.toLowerCase());
          const isNumericErrorCode = typeof val === 'number' && (val < 0 || val >= 400);
          const hasExplicitErrSignal = Boolean(msgStr) || isExplicitErrKey || isNumericErrorCode;
          if (hasExplicitErrSignal) {
            return {
              isSoftErr: true,
              errDetail: `${codeKey}=${JSON.stringify(val)}`,
              message: msgStr,
            };
          }
        }
      }
    }

    return { isSoftErr: false, errDetail: '', message: '' };
  }

  private async inspectResponseBody(session: CdpSession, rec: NetworkRecord): Promise<void> {
    const status = rec.status ?? 200;
    let bodyText = '';
    try {
      const res = await session.send<{ body: string; base64Encoded: boolean }>(
        'Network.getResponseBody',
        { requestId: rec.reqId },
        2000
      );
      bodyText = res.base64Encoded
        ? Buffer.from(res.body, 'base64').toString('utf8')
        : res.body;
      const safeBody = redactSensitiveBody(bodyText) ?? bodyText;
      rec.responseBody = safeBody.slice(0, 4000);
    } catch {
      // body may be empty or evicted
    }

    if (this.isIgnored(rec.url)) return;

    const redactedPreview = (rec.responseBody ?? redactSensitiveBody(bodyText) ?? bodyText).slice(0, 350);

    if (status >= 400) {
      if (status === 404 && rec.url.endsWith('/favicon.ico')) return;
      rec.anomaly = {
        reqId: rec.reqId,
        method: rec.method,
        url: rec.url,
        status,
        durationMs: rec.durationMs ?? 0,
        kind: 'http_error',
        summary: `${rec.method} ${this.shortUrl(rec.url)} -> HTTP ${status}`,
        requestBodyPreview: rec.requestBody?.slice(0, 300),
        responseBodyPreview: redactedPreview,
      };
      return;
    }

    const soft = this.evaluateSoftErrorPayload(bodyText);
    if (soft.isSoftErr) {
      rec.anomaly = {
        reqId: rec.reqId,
        method: rec.method,
        url: rec.url,
        status,
        durationMs: rec.durationMs ?? 0,
        kind: 'soft_api_error',
        summary: `${rec.method} ${this.shortUrl(rec.url)} -> HTTP ${status} SOFT_ERROR (${soft.errDetail}${
          soft.message ? `: "${soft.message}"` : ''
        })`,
        requestBodyPreview: rec.requestBody?.slice(0, 300),
        responseBodyPreview: redactedPreview,
      };
    }
  }

  private shortUrl(rawUrl: string): string {
    try {
      const u = new URL(rawUrl);
      const pathAndQuery = u.pathname + (u.search ? u.search.slice(0, 40) : '');
      return pathAndQuery || rawUrl.slice(0, 80);
    } catch {
      return rawUrl.slice(0, 80);
    }
  }

  createCheckpoint(): TelemetryCheckpoint {
    return {
      reqSeq: this.nextReqSeq,
      consoleSeq: this.nextConsoleSeq,
      downloadSeq: this.nextDownloadSeq,
      timestamp: Date.now(),
    };
  }

  /**
   * Counts ONLY non-streaming causal requests started since checkpoint that are still in-flight.
   * Completely immune to persistent SSE / WebSocket streams AND 500-item ring buffer wraparound!
   */
  getActiveCausalInFlightCount(cp: TelemetryCheckpoint): number {
    let active = 0;
    const now = Date.now();
    for (let i = this.orderedReqEntries.length - 1; i >= 0; i--) {
      const entry = this.orderedReqEntries[i];
      if (entry.seq < cp.reqSeq) break;
      const rec = this.requests.get(entry.reqId);
      if (!rec || rec.isStreaming) continue;
      if (rec.endTime === undefined && now - rec.startTime < 8000) {
        active++;
      }
    }
    return active;
  }

  /**
   * Checks whether a network response matching `pattern` completed since checkpoint `cp`.
   */
  hasCompletedResponseMatching(cp: TelemetryCheckpoint, pattern: string): NetworkRecord | undefined {
    const matcher = compilePatternMatcher(pattern);
    for (let i = this.orderedReqEntries.length - 1; i >= 0; i--) {
      const entry = this.orderedReqEntries[i];
      if (entry.seq < cp.reqSeq) break;
      const rec = this.requests.get(entry.reqId);
      if (rec && rec.endTime !== undefined && matcher(rec.url)) {
        return rec;
      }
    }
    return undefined;
  }

  async flushPendingBodyInspections(timeoutMs = 150): Promise<void> {
    if (this.pendingBodyInspections.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.pendingBodyInspections)),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  collectDelta(cp: TelemetryCheckpoint): TelemetryDelta {
    const newEntries = this.orderedReqEntries.filter((e) => e.seq >= cp.reqSeq);
    const networkAnomalies: NetworkAnomaly[] = [];
    const completedUrls: string[] = [];
    let causalRequests = 0;

    for (const entry of newEntries) {
      const rec = this.requests.get(entry.reqId);
      if (!rec) continue;
      if (!rec.isStreaming) causalRequests++;
      if (rec.endTime !== undefined) {
        completedUrls.push(`${rec.method} ${this.shortUrl(rec.url)} (${rec.status ?? 'ERR'})`);
      }
      if (rec.anomaly) {
        networkAnomalies.push(rec.anomaly);
      }
    }

    const consoleSlice: ConsoleAnomaly[] = this.consoleAnomalies
      .filter((c) => c.seq >= cp.consoleSeq)
      .map(({ seq: _seq, ...rest }) => rest);

    const downloadSlice = this.downloads
      .filter((d) => d.seq >= cp.downloadSeq)
      .map(({ seq: _seq, ...rest }) => rest);

    return {
      totalRequests: newEntries.length,
      causalRequests,
      completedUrls,
      networkAnomalies,
      consoleAnomalies: consoleSlice,
      downloads: downloadSlice,
    };
  }

  inspectRequests(options?: { last?: number; reqId?: string; anomaliesOnly?: boolean }): NetworkRecord[] {
    if (options?.reqId) {
      const single = this.requests.get(options.reqId);
      return single ? [single] : [];
    }
    const list: NetworkRecord[] = [];
    for (let i = this.orderedReqEntries.length - 1; i >= 0; i--) {
      const rec = this.requests.get(this.orderedReqEntries[i].reqId);
      if (!rec) continue;
      if (options?.anomaliesOnly && !rec.anomaly) continue;
      list.push(rec);
      if (list.length >= (options?.last ?? 20)) break;
    }
    return list.reverse();
  }

  inspectConsole(options?: { last?: number; level?: string }): ConsoleLogEntry[] {
    const targetLevel = options?.level?.toLowerCase();
    const filtered = targetLevel
      ? this.consoleLogs.filter((c) => c.level === targetLevel)
      : this.consoleLogs;
    const limit = options?.last ?? 50;
    return filtered.slice(-limit);
  }

  inspectWebSockets(options?: { last?: number; urlFilter?: string }): WebSocketFrameEntry[] {
    const filter = options?.urlFilter?.toLowerCase();
    const filtered = filter
      ? this.wsFrames.filter((f) => f.url.toLowerCase().includes(filter))
      : this.wsFrames;
    const limit = options?.last ?? 50;
    return filtered.slice(-limit);
  }

  /**
   * Exports all captured (already redacted) network records into a standard HAR 1.2 archive file.
   */
  exportHar(outPath: string): { path: string; entryCount: number } {
    const absPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const entries = this.orderedReqEntries
      .map((e) => this.requests.get(e.reqId))
      .filter((r): r is NetworkRecord => Boolean(r))
      .map((r) => {
        const reqHeaders = Object.entries(r.requestHeaders ?? {}).map(([name, value]) => ({ name, value }));
        const respHeaders = Object.entries(r.responseHeaders ?? {}).map(([name, value]) => ({ name, value }));
        const bodyLen = r.responseBody ? Buffer.byteLength(r.responseBody, 'utf8') : 0;
        return {
          startedDateTime: new Date(r.startTime).toISOString(),
          time: r.durationMs ?? 0,
          request: {
            method: r.method,
            url: r.url,
            httpVersion: 'HTTP/1.1',
            cookies: [],
            headers: reqHeaders,
            queryString: [],
            headersSize: -1,
            bodySize: r.requestBody ? Buffer.byteLength(r.requestBody, 'utf8') : 0,
            ...(r.requestBody ? { postData: { mimeType: 'application/json', text: r.requestBody } } : {}),
          },
          response: {
            status: r.status ?? 0,
            statusText: r.failedText ?? '',
            httpVersion: 'HTTP/1.1',
            cookies: [],
            headers: respHeaders,
            content: {
              size: bodyLen,
              mimeType: r.mimeType ?? 'application/octet-stream',
              ...(r.responseBody ? { text: r.responseBody } : {}),
            },
            redirectURL: '',
            headersSize: -1,
            bodySize: bodyLen,
          },
          cache: {},
          timings: { send: 0, wait: r.durationMs ?? 0, receive: 0 },
          _resourceType: r.resourceType,
          ...(r.anomaly ? { _bpAnomaly: r.anomaly } : {}),
        };
      });

    const har = {
      log: {
        version: '1.2',
        creator: { name: 'browser-pilot', version: BP_VERSION },
        entries,
      },
    };
    fs.writeFileSync(absPath, JSON.stringify(har, null, 2), 'utf8');
    return { path: absPath, entryCount: entries.length };
  }

  getAllAnomalies(): { network: NetworkAnomaly[]; console: ConsoleAnomaly[] } {
    const network: NetworkAnomaly[] = [];
    for (const entry of this.orderedReqEntries) {
      const rec = this.requests.get(entry.reqId);
      if (rec?.anomaly) network.push(rec.anomaly);
    }
    return {
      network,
      console: this.consoleAnomalies.map(({ seq: _seq, ...rest }) => rest),
    };
  }

  getSlowestApiRequest(): { url: string; method: string; durationMs: number } | undefined {
    let slowest: { url: string; method: string; durationMs: number } | undefined;
    for (const entry of this.orderedReqEntries) {
      const rec = this.requests.get(entry.reqId);
      if (!rec || rec.isStreaming || rec.durationMs === undefined) continue;
      const isApi =
        rec.resourceType === 'XHR' ||
        rec.resourceType === 'Fetch' ||
        (rec.mimeType ?? '').includes('json');
      if (!isApi) continue;
      if (!slowest || rec.durationMs > slowest.durationMs) {
        slowest = { url: rec.url, method: rec.method, durationMs: rec.durationMs };
      }
    }
    return slowest;
  }

  getCompletedDownloads(): Array<{ guid: string; suggestedFilename: string; filePath?: string }> {
    return this.downloads
      .filter((d) => d.state === 'completed')
      .map(({ seq: _seq, state: _state, ...rest }) => rest);
  }

  clear(): void {
    this.requests.clear();
    this.orderedReqEntries.length = 0;
    this.redirectCounts.clear();
    this.consoleAnomalies.length = 0;
    this.consoleLogs.length = 0;
    this.wsUrls.clear();
    this.wsFrames.length = 0;
    this.downloads.length = 0;
  }
}
