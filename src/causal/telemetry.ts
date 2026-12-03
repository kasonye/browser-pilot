import fs from 'node:fs';
import path from 'node:path';
import type { CdpSession } from '../cdp/multiplexer.js';
import type {
  ConsoleAnomaly,
  DialogPolicy,
  NetworkAnomaly,
  NetworkRecord,
  SoftErrorRuleConfig,
  TelemetryDelta,
} from '../protocol/ipc.js';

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

export interface TelemetryCheckpoint {
  reqIndex: number;
  consoleIndex: number;
  downloadIndex: number;
  timestamp: number;
}

/**
 * Full-Stack QA Telemetry Engine:
 * Passively intercepts Network (XHR/Fetch/Document), JSON Soft-Errors (HTTP 200 + error payload),
 * Console Errors, Uncaught Exceptions, JS Dialogs (preventing thread deadlocks), and File Downloads.
 */
export class TelemetryMonitor {
  private readonly requests = new Map<string, NetworkRecord>();
  private readonly orderedReqIds: string[] = [];
  private readonly consoleAnomalies: ConsoleAnomaly[] = [];
  private readonly downloads: Array<{
    guid: string;
    suggestedFilename: string;
    state: string;
    filePath?: string;
  }> = [];
  private readonly pendingBodyInspections = new Set<Promise<void>>();
  private readonly boundSessions = new WeakSet<CdpSession>();
  private softErrorConfig: Required<SoftErrorRuleConfig>;
  private dialogPolicy?: DialogPolicy;
  public lastDialogText?: string;

  setDialogPolicy(policy?: DialogPolicy): void {
    this.dialogPolicy = policy;
  }

  getDialogPolicy(): DialogPolicy | undefined {
    return this.dialogPolicy;
  }

  constructor(softErrorRules?: SoftErrorRuleConfig) {
    this.softErrorConfig = {
      enabled: softErrorRules?.enabled ?? true,
      codeFields: softErrorRules?.codeFields ?? ['code', 'errCode', 'errorCode', 'retCode'],
      successCodes: softErrorRules?.successCodes ?? Array.from(DEFAULT_SUCCESS_CODES),
      successFlagFields: softErrorRules?.successFlagFields ?? ['success', 'ok'],
      messageFields: softErrorRules?.messageFields ?? ['message', 'msg', 'error', 'errMsg', 'detail'],
    };
  }

  attachRootSession(rootSession: CdpSession, downloadDir?: string): void {
    if (this.boundSessions.has(rootSession)) return;
    this.boundSessions.add(rootSession);

    rootSession.on('Browser.downloadWillBegin', (params: any) => {
      this.downloads.push({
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

      const resourceType: string = params.type ?? 'Other';
      const headers: Record<string, string> = params.request?.headers ?? {};
      const acceptHeader = (headers['Accept'] ?? headers['accept'] ?? '').toLowerCase();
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
        requestHeaders: headers,
        requestBody: params.request?.postData,
        isStreaming,
      };
      this.requests.set(reqId, rec);
      this.orderedReqIds.push(reqId);
      if (this.orderedReqIds.length > 500) {
        const oldest = this.orderedReqIds.shift();
        if (oldest) this.requests.delete(oldest);
      }
    });

    session.on('Network.responseReceived', (params: any) => {
      const rec = this.requests.get(params.requestId);
      if (!rec) return;
      rec.status = params.response?.status;
      const mime = String(params.response?.mimeType ?? '');
      rec.mimeType = mime;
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

    session.on('Runtime.consoleAPICalled', (params: any) => {
      const type: string = params.type;
      if (type !== 'error' && type !== 'assert') return;
      const text = (params.args ?? [])
        .map((a: any) => a.value ?? a.description ?? '')
        .filter(Boolean)
        .join(' ')
        .slice(0, 500);
      if (!text) return;
      // Ignore noisy favicon 404 console message
      if (text.includes('favicon.ico')) return;

      this.consoleAnomalies.push({
        timestamp: Date.now(),
        level: 'error',
        text,
        url: params.stackTrace?.callFrames?.[0]?.url,
      });
    });

    session.on('Runtime.exceptionThrown', (params: any) => {
      const details = params.exceptionDetails;
      const desc =
        details?.exception?.description ?? details?.text ?? 'Uncaught JavaScript Exception';
      this.consoleAnomalies.push({
        timestamp: Date.now(),
        level: 'uncaught',
        text: String(desc).slice(0, 600),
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
      this.consoleAnomalies.push({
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

    // Note: Do NOT send deprecated Page.setDownloadBehavior here; modern Chromium uses
    // Browser.setDownloadBehavior on rootSession, and calling Page.setDownloadBehavior cancels active downloads!
    void downloadDir;

    session.on('Page.downloadWillBegin', (params: any) => {
      this.downloads.push({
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
      rec.responseBody = bodyText.slice(0, 4000);
    } catch {
      // body may be empty or evicted
    }

    if (status >= 400) {
      // Ignore harmless /favicon.ico 404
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
        responseBodyPreview: bodyText.slice(0, 350),
      };
      return;
    }

    // Soft API Error Sniffer on HTTP 2xx JSON payloads
    if (!bodyText || (!bodyText.startsWith('{') && !bodyText.trimStart().startsWith('{'))) {
      return;
    }

    try {
      const parsed = JSON.parse(bodyText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

      const allowedSet = new Set(this.softErrorConfig.successCodes);
      let isSoftErr = false;
      let errDetail = '';

      for (const flagKey of this.softErrorConfig.successFlagFields) {
        if (flagKey in parsed && parsed[flagKey] === false) {
          isSoftErr = true;
          errDetail = `${flagKey}=false`;
          break;
        }
      }

      if (!isSoftErr) {
        for (const codeKey of this.softErrorConfig.codeFields) {
          if (codeKey in parsed && parsed[codeKey] !== null && parsed[codeKey] !== undefined) {
            const val = parsed[codeKey];
            if ((typeof val === 'number' || typeof val === 'string') && !allowedSet.has(val)) {
              isSoftErr = true;
              errDetail = `${codeKey}=${JSON.stringify(val)}`;
              break;
            }
          }
        }
      }

      if (isSoftErr) {
        let msgStr = '';
        for (const msgKey of this.softErrorConfig.messageFields) {
          if (typeof parsed[msgKey] === 'string' && parsed[msgKey].trim()) {
            msgStr = parsed[msgKey].trim();
            break;
          }
        }
        rec.anomaly = {
          reqId: rec.reqId,
          method: rec.method,
          url: rec.url,
          status,
          durationMs: rec.durationMs ?? 0,
          kind: 'soft_api_error',
          summary: `${rec.method} ${this.shortUrl(rec.url)} -> HTTP ${status} SOFT_ERROR (${errDetail}${msgStr ? `: "${msgStr}"` : ''})`,
          requestBodyPreview: rec.requestBody?.slice(0, 300),
          responseBodyPreview: bodyText.slice(0, 350),
        };
      }
    } catch {
      // non-JSON response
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
      reqIndex: this.orderedReqIds.length,
      consoleIndex: this.consoleAnomalies.length,
      downloadIndex: this.downloads.length,
      timestamp: Date.now(),
    };
  }

  /**
   * Counts ONLY non-streaming causal requests started since checkpoint that are still in-flight.
   * Completely immune to persistent SSE (EventSource) and WebSocket streams!
   */
  getActiveCausalInFlightCount(cp: TelemetryCheckpoint): number {
    let active = 0;
    const now = Date.now();
    for (let i = cp.reqIndex; i < this.orderedReqIds.length; i++) {
      const rec = this.requests.get(this.orderedReqIds[i]);
      if (!rec || rec.isStreaming) continue;
      if (rec.endTime === undefined && now - rec.startTime < 8000) {
        active++;
      }
    }
    return active;
  }

  async flushPendingBodyInspections(timeoutMs = 150): Promise<void> {
    if (this.pendingBodyInspections.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.pendingBodyInspections)),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  collectDelta(cp: TelemetryCheckpoint): TelemetryDelta {
    const newReqIds = this.orderedReqIds.slice(cp.reqIndex);
    const networkAnomalies: NetworkAnomaly[] = [];
    const completedUrls: string[] = [];
    let causalRequests = 0;

    for (const id of newReqIds) {
      const rec = this.requests.get(id);
      if (!rec) continue;
      if (!rec.isStreaming) causalRequests++;
      if (rec.endTime !== undefined) {
        completedUrls.push(`${rec.method} ${this.shortUrl(rec.url)} (${rec.status ?? 'ERR'})`);
      }
      if (rec.anomaly) {
        networkAnomalies.push(rec.anomaly);
      }
    }

    const consoleSlice = this.consoleAnomalies.slice(cp.consoleIndex);
    const downloadSlice = this.downloads.slice(cp.downloadIndex);

    return {
      totalRequests: newReqIds.length,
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
    for (let i = this.orderedReqIds.length - 1; i >= 0; i--) {
      const rec = this.requests.get(this.orderedReqIds[i]);
      if (!rec) continue;
      if (options?.anomaliesOnly && !rec.anomaly) continue;
      list.push(rec);
      if (list.length >= (options?.last ?? 20)) break;
    }
    return list.reverse();
  }

  getAllAnomalies(): { network: NetworkAnomaly[]; console: ConsoleAnomaly[] } {
    const network: NetworkAnomaly[] = [];
    for (const id of this.orderedReqIds) {
      const rec = this.requests.get(id);
      if (rec?.anomaly) network.push(rec.anomaly);
    }
    return { network, console: [...this.consoleAnomalies] };
  }

  getSlowestApiRequest(): { url: string; method: string; durationMs: number } | undefined {
    let slowest: { url: string; method: string; durationMs: number } | undefined;
    for (const id of this.orderedReqIds) {
      const rec = this.requests.get(id);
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
    return this.downloads.filter((d) => d.state === 'completed');
  }

  clear(): void {
    this.requests.clear();
    this.orderedReqIds.length = 0;
    this.consoleAnomalies.length = 0;
    this.downloads.length = 0;
  }
}
