import WebSocket from 'ws';
import type { CdpTransport } from '../cdp/transport.js';
import { BpError } from '../protocol/errors.js';

const BIDI_SPECIAL_KEYS: Record<string, string> = {
  Backspace: '\uE003',
  Tab: '\uE004',
  Enter: '\uE007',
  Shift: '\uE008',
  Control: '\uE009',
  Alt: '\uE00A',
  Escape: '\uE00C',
  ' ': ' ',
  Space: ' ',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  End: '\uE010',
  Home: '\uE011',
  ArrowLeft: '\uE012',
  ArrowUp: '\uE013',
  ArrowRight: '\uE014',
  ArrowDown: '\uE015',
  Insert: '\uE016',
  Delete: '\uE017',
  F1: '\uE031',
  F2: '\uE032',
  F3: '\uE033',
  F4: '\uE034',
  F5: '\uE035',
  F6: '\uE036',
  F7: '\uE037',
  F8: '\uE038',
  F9: '\uE039',
  F10: '\uE03A',
  F11: '\uE03B',
  F12: '\uE03C',
  Meta: '\uE03D',
};

export function translateBiDiKey(rawKey: string): string {
  return BIDI_SPECIAL_KEYS[rawKey] ?? (rawKey.length === 1 ? rawKey : '');
}

/**
 * Recursively converts a W3C WebDriver BiDi RemoteValue into a standard JavaScript value.
 */
export function deserializeBiDiValue(rv: any): any {
  if (!rv || typeof rv !== 'object') return rv;

  switch (rv.type) {
    case 'undefined':
      return undefined;
    case 'null':
      return null;
    case 'string':
    case 'boolean':
      return rv.value;
    case 'number': {
      if (rv.value === 'NaN') return NaN;
      if (rv.value === 'Infinity') return Infinity;
      if (rv.value === '-Infinity') return -Infinity;
      if (rv.value === '-0') return -0;
      return Number(rv.value);
    }
    case 'bigint':
      return Number(rv.value);
    case 'array':
    case 'set':
      return Array.isArray(rv.value) ? rv.value.map(deserializeBiDiValue) : [];
    case 'object':
    case 'map': {
      const obj: Record<string, any> = {};
      if (Array.isArray(rv.value)) {
        for (const pair of rv.value) {
          if (Array.isArray(pair) && pair.length === 2) {
            const rawKey = pair[0];
            const k = typeof rawKey === 'string' ? rawKey : String(deserializeBiDiValue(rawKey));
            obj[k] = deserializeBiDiValue(pair[1]);
          }
        }
      }
      return obj;
    }
    default:
      return rv.value;
  }
}

export function classifyBiDiResourceType(
  url: string,
  headersObj: Record<string, string>,
  destination?: string,
  initiatorType?: string
): string {
  const accept = (headersObj['Accept'] ?? headersObj['accept'] ?? '').toLowerCase();
  const dest = (destination ?? headersObj['Sec-Fetch-Dest'] ?? headersObj['sec-fetch-dest'] ?? '').toLowerCase();

  if (accept.includes('text/event-stream') || dest === 'eventsource') return 'EventSource';
  if (/^wss?:\/\//i.test(url)) return 'WebSocket';

  switch (dest) {
    case 'script':
    case 'worker':
    case 'sharedworker':
    case 'serviceworker':
      return 'Script';
    case 'style':
      return 'Stylesheet';
    case 'image':
      return 'Image';
    case 'font':
      return 'Font';
    case 'document':
    case 'iframe':
    case 'frame':
      return 'Document';
    case 'audio':
    case 'video':
    case 'media':
      return 'Media';
  }

  const init = (initiatorType ?? '').toLowerCase();
  if (init === 'xmlhttprequest') return 'XHR';
  if (init === 'fetch') return 'Fetch';

  // Fallback by static asset URL pathname extension so static files never trigger getResponseBody!
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (/\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/.test(pathname)) return 'Image';
    if (/\.(?:css)$/.test(pathname)) return 'Stylesheet';
    if (/\.(?:m?js|cjs|map)$/.test(pathname)) return 'Script';
    if (/\.(?:woff2?|ttf|otf|eot)$/.test(pathname)) return 'Font';
    if (/\.(?:mp4|webm|ogg|mp3|wav)$/.test(pathname)) return 'Media';
  } catch {
    // ignore malformed URL
  }

  return 'Fetch';
}

/**
 * Native W3C WebDriver BiDi <-> CdpMultiplexer Protocol Bridge.
 * Allows Browser-Pilot's entire Perception, Actuation, Guarded Micro-Batch, and Full-Stack Telemetry
 * stack to drive modern Firefox (v129–150+) natively over WebSocket with ZERO geckodriver dependency!
 */
export class FirefoxBiDiBridgeTransport implements CdpTransport {
  public readonly isBiDi = true;
  private readonly ws: WebSocket;
  private messageCallback?: (message: string) => void;
  private closeCallback?: (err?: Error) => void;
  private closed = false;
  private nextBiDiId = 1;
  private readonly pendingBiDi = new Map<
    number,
    { resolve: (res: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly knownContexts = new Map<
    string,
    { url: string; title: string; isChild?: boolean; parentContextId?: string }
  >();
  private preloadSources: string[] = [];
  private dataCollectorId?: string;
  private activeInterceptIds: string[] = [];
  private offlineInterceptId?: string;
  private readonly mockedBodies = new Map<string, string>();
  private readonly lastDownloadGuidByCtx = new Map<string, string>();
  private lastMousePos = { x: 100, y: 100 };
  private readonly acceptInsecureCerts: boolean;
  private readonly headless: boolean;

  private constructor(ws: WebSocket, acceptInsecureCerts = true, headless = false) {
    this.ws = ws;
    this.acceptInsecureCerts = acceptInsecureCerts;
    this.headless = headless;
    this.ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      this.handleBiDiFrame(text);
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

  static async connect(
    wsEndpoint: string,
    timeoutMs = 20_000,
    options?: { acceptInsecureCerts?: boolean; headless?: boolean }
  ): Promise<FirefoxBiDiBridgeTransport> {
    const sessionUrl = wsEndpoint.endsWith('/session')
      ? wsEndpoint
      : `${wsEndpoint.replace(/\/+$/, '')}/session`;

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(sessionUrl, {
        perMessageDeflate: false,
        maxPayload: 256 * 1024 * 1024,
      });
      const timer = setTimeout(() => {
        sock.terminate();
        reject(new BpError('BROWSER_LAUNCH_FAILED', `Firefox BiDi handshake timed out at ${sessionUrl}`));
      }, timeoutMs);

      sock.once('open', () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(new BpError('BROWSER_LAUNCH_FAILED', `Firefox BiDi WebSocket failed: ${err.message}`));
      });
    });

    const bridge = new FirefoxBiDiBridgeTransport(
      ws,
      options?.acceptInsecureCerts !== false,
      Boolean(options?.headless)
    );
    await bridge.initializeBiDiSession();
    return bridge;
  }

  private async initializeBiDiSession(): Promise<void> {
    await this.callBiDi('session.new', {
      capabilities: {
        alwaysMatch: {
          acceptInsecureCerts: this.acceptInsecureCerts,
          unhandledPromptBehavior: {
            default: 'ignore',
          },
        },
      },
    });

    await this.callBiDi('session.subscribe', {
      events: [
        'browsingContext.contextCreated',
        'browsingContext.contextDestroyed',
        'browsingContext.domContentLoaded',
        'browsingContext.load',
        'browsingContext.navigationCommitted',
        'browsingContext.fragmentNavigated',
        'browsingContext.userPromptOpened',
        'network.beforeRequestSent',
        'network.responseStarted',
        'network.responseCompleted',
        'network.fetchError',
        'log.entryAdded',
      ],
    });

    // Best-effort download event subscription (supported on modern Firefox BiDi v136+)
    await this.callBiDi('session.subscribe', {
      events: ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd'],
    }).catch(() => {});

    // Enable response (and best-effort request) body collection so HTTP 200 JSON Soft-API Error sniffing works in Firefox!
    const collector = await this.callBiDi('network.addDataCollector', {
      dataTypes: ['response', 'request'],
      maxEncodedDataSize: 2 * 1024 * 1024,
    })
      .catch(() =>
        this.callBiDi('network.addDataCollector', {
          dataTypes: ['response'],
          maxEncodedDataSize: 2 * 1024 * 1024,
        })
      )
      .catch(() => null);
    if (collector?.collector) {
      this.dataCollectorId = collector.collector;
    }

    const tree = await this.callBiDi('browsingContext.getTree', {});
    const registerTree = (contexts: any[], parentId?: string) => {
      for (const ctx of contexts ?? []) {
        const isChild = Boolean(parentId || ctx.parent);
        this.knownContexts.set(ctx.context, {
          url: ctx.url ?? 'about:blank',
          title: '',
          isChild,
          parentContextId: parentId ?? ctx.parent ?? undefined,
        });
        if (Array.isArray(ctx.children) && ctx.children.length > 0) {
          registerTree(ctx.children, ctx.context);
        }
      }
    };
    registerTree(tree?.contexts ?? []);
  }

  private callBiDi(method: string, params: Record<string, unknown> = {}, timeoutMs = 25_000): Promise<any> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new BpError('BROWSER_NOT_CONNECTED', 'Firefox BiDi WebSocket is closed'));
    }
    const id = this.nextBiDiId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingBiDi.delete(id)) {
          reject(new BpError('CDP_TIMEOUT', `Firefox BiDi ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pendingBiDi.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private emitToMux(payload: Record<string, unknown>): void {
    if (this.messageCallback && !this.closed) {
      this.messageCallback(JSON.stringify(payload));
    }
  }

  private handleBiDiFrame(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Response to internal BiDi command
    if (typeof msg.id === 'number') {
      const pending = this.pendingBiDi.get(msg.id);
      if (!pending) return;
      this.pendingBiDi.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.type === 'error') {
        pending.reject(new Error(`${msg.error ?? 'bidi_error'}: ${msg.message ?? 'BiDi command failed'}`));
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    // BiDi asynchronous event -> translate to CdpMultiplexer event format!
    if (msg.type === 'event' && typeof msg.method === 'string') {
      const p = msg.params ?? {};

      switch (msg.method) {
        case 'browsingContext.contextCreated': {
          const ctxId: string = p.context;
          if (!ctxId) break;
          const parentContextId: string | undefined = typeof p.parent === 'string' && p.parent ? p.parent : undefined;
          const isChild = Boolean(parentContextId);
          const info = {
            targetId: ctxId,
            type: isChild ? 'iframe' : 'page',
            title: '',
            url: p.url ?? 'about:blank',
            attached: true,
          };
          this.knownContexts.set(ctxId, { url: info.url, title: '', isChild, parentContextId });
          this.emitToMux({
            ...(parentContextId ? { sessionId: parentContextId } : {}),
            method: 'Target.attachedToTarget',
            params: {
              sessionId: ctxId,
              waitingForDebugger: false,
              targetInfo: info,
            },
          });
          break;
        }

        case 'browsingContext.downloadWillBegin': {
          const ctxId: string = p.context;
          const guid = p.navigation ?? `fx-dl-${Date.now()}`;
          if (ctxId) this.lastDownloadGuidByCtx.set(ctxId, guid);
          this.emitToMux({
            sessionId: ctxId,
            method: 'Page.downloadWillBegin',
            params: {
              guid,
              suggestedFilename: p.suggestedFilename ?? 'download',
            },
          });
          break;
        }

        case 'browsingContext.downloadEnd': {
          const ctxId: string = p.context;
          const guid = p.navigation ?? (ctxId ? this.lastDownloadGuidByCtx.get(ctxId) : undefined) ?? '';
          if (ctxId) this.lastDownloadGuidByCtx.delete(ctxId);
          this.emitToMux({
            sessionId: ctxId,
            method: 'Page.downloadProgress',
            params: {
              guid,
              state: p.status === 'complete' ? 'completed' : 'canceled',
            },
          });
          break;
        }

        case 'browsingContext.contextDestroyed': {
          const ctxId: string = p.context;
          if (this.knownContexts.has(ctxId)) {
            this.knownContexts.delete(ctxId);
            this.emitToMux({
              method: 'Target.detachedFromTarget',
              params: { sessionId: ctxId, targetId: ctxId },
            });
          }
          break;
        }

        case 'browsingContext.navigationCommitted':
        case 'browsingContext.fragmentNavigated':
        case 'browsingContext.load': {
          const ctxId: string = p.context;
          if (ctxId && this.knownContexts.has(ctxId)) {
            const cur = this.knownContexts.get(ctxId)!;
            if (p.url) cur.url = p.url;
            this.emitToMux({
              method: 'Target.targetInfoChanged',
              params: {
                targetInfo: {
                  targetId: ctxId,
                  type: cur.isChild ? 'iframe' : 'page',
                  title: cur.title,
                  url: cur.url,
                  attached: true,
                },
              },
            });
          }
          break;
        }

        case 'network.beforeRequestSent': {
          const ctxId: string = p.context;
          const req = p.request ?? {};
          const headersObj: Record<string, string> = {};
          for (const h of req.headers ?? []) {
            if (h?.name && h?.value?.value !== undefined) {
              headersObj[h.name] = String(h.value.value);
            }
          }
          const reqUrl = String(req.url ?? '');
          const rType = classifyBiDiResourceType(reqUrl, headersObj, req.destination, p.initiator?.type);

          this.emitToMux({
            sessionId: ctxId,
            method: 'Network.requestWillBeSent',
            params: {
              requestId: req.request,
              type: rType,
              request: {
                url: reqUrl,
                method: req.method ?? 'GET',
                headers: headersObj,
              },
            },
          });

          // If request is blocked by BiDi network.addIntercept:
          if (p.isBlocked) {
            if (this.offlineInterceptId && this.activeInterceptIds.length === 0) {
              void this.callBiDi('network.failRequest', { request: req.request }).catch(() => {});
            } else {
              this.emitToMux({
                sessionId: ctxId,
                method: 'Fetch.requestPaused',
                params: {
                  requestId: req.request,
                  request: {
                    url: req.url ?? '',
                    method: req.method ?? 'GET',
                  },
                },
              });
            }
          }
          break;
        }

        case 'network.responseStarted': {
          if (p.isBlocked) {
            const ctxId: string = p.context;
            const req = p.request ?? {};
            const resp = p.response ?? {};
            const responseHeaders = (resp.headers ?? [])
              .filter((h: any) => h?.name && h?.value?.value !== undefined)
              .map((h: any) => ({ name: String(h.name), value: String(h.value.value) }));
            this.emitToMux({
              sessionId: ctxId,
              method: 'Fetch.requestPaused',
              params: {
                requestId: req.request,
                request: {
                  url: req.url ?? '',
                  method: req.method ?? 'GET',
                },
                responseStatusCode: resp.status ?? 200,
                responseHeaders,
              },
            });
          }
          break;
        }

        case 'network.responseCompleted': {
          const ctxId: string = p.context;
          const req = p.request ?? {};
          const resp = p.response ?? {};
          const respHeaders: Record<string, string> = {};
          for (const h of resp.headers ?? []) {
            if (h?.name && h?.value?.value !== undefined) {
              respHeaders[String(h.name)] = String(h.value.value);
            }
          }
          this.emitToMux({
            sessionId: ctxId,
            method: 'Network.responseReceived',
            params: {
              requestId: req.request,
              response: {
                status: resp.status ?? 200,
                mimeType: resp.mimeType ?? '',
                headers: respHeaders,
              },
            },
          });
          this.emitToMux({
            sessionId: ctxId,
            method: 'Network.loadingFinished',
            params: {
              requestId: req.request,
            },
          });
          break;
        }

        case 'network.fetchError': {
          const ctxId: string = p.context;
          const req = p.request ?? {};
          this.emitToMux({
            sessionId: ctxId,
            method: 'Network.loadingFailed',
            params: {
              requestId: req.request,
              errorText: p.errorText ?? 'Network Error',
            },
          });
          break;
        }

        case 'log.entryAdded': {
          const ctxId: string = p.source?.context;
          if (!ctxId) break;
          const topFrame = p.stackTrace?.callFrames?.[0];
          const stackTrace = topFrame
            ? {
                callFrames: [
                  {
                    url: topFrame.url,
                    lineNumber: typeof topFrame.lineNumber === 'number' ? topFrame.lineNumber : undefined,
                  },
                ],
              }
            : undefined;

          if (p.type === 'javascript' && p.level === 'error') {
            this.emitToMux({
              sessionId: ctxId,
              method: 'Runtime.exceptionThrown',
              params: {
                exceptionDetails: {
                  text: p.text ?? 'Uncaught Error',
                  url: topFrame?.url,
                  lineNumber: typeof topFrame?.lineNumber === 'number' ? topFrame.lineNumber : undefined,
                },
              },
            });
          } else {
            const rawMethod = String(p.method ?? p.level ?? 'log').toLowerCase();
            const consoleType = rawMethod === 'warn' ? 'warning' : rawMethod;
            const args =
              Array.isArray(p.args) && p.args.length > 0
                ? p.args.map((a: any) => ({ value: deserializeBiDiValue(a) }))
                : [{ value: p.text ?? '' }];
            this.emitToMux({
              sessionId: ctxId,
              method: 'Runtime.consoleAPICalled',
              params: {
                type: consoleType,
                args,
                ...(stackTrace ? { stackTrace } : {}),
              },
            });
          }
          break;
        }

        case 'browsingContext.userPromptOpened': {
          const ctxId: string = p.context;
          this.emitToMux({
            sessionId: ctxId,
            method: 'Page.javascriptDialogOpening',
            params: {
              type: p.type ?? 'alert',
              message: p.message ?? '',
              defaultPrompt: p.defaultValue,
            },
          });
          break;
        }
      }
    }
  }

  send(rawMessage: string): void {
    let cmd: { id: number; method: string; params?: Record<string, any>; sessionId?: string };
    try {
      cmd = JSON.parse(rawMessage);
    } catch {
      return;
    }

    void this.translateAndExecute(cmd)
      .then((result) => {
        this.emitToMux({
          id: cmd.id,
          ...(cmd.sessionId ? { sessionId: cmd.sessionId } : {}),
          result: result ?? {},
        });
      })
      .catch((err) => {
        this.emitToMux({
          id: cmd.id,
          ...(cmd.sessionId ? { sessionId: cmd.sessionId } : {}),
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      });
  }

  private async translateAndExecute(cmd: {
    id: number;
    method: string;
    params?: Record<string, any>;
    sessionId?: string;
  }): Promise<any> {
    const p = cmd.params ?? {};
    const ctx = cmd.sessionId;

    switch (cmd.method) {
      case 'Browser.getVersion':
        return { product: 'Firefox-BiDi', protocolVersion: 'BiDi-1.0' };

      case 'Browser.close':
        await this.callBiDi('browser.close', {}).catch(() => {});
        return {};

      case 'Target.setDiscoverTargets':
        return {};

      case 'Target.setAutoAttach': {
        if (!ctx) {
          // Emit existing top-level contexts as attached page sessions
          for (const [cId, meta] of this.knownContexts.entries()) {
            queueMicrotask(() => {
              this.emitToMux({
                method: 'Target.attachedToTarget',
                params: {
                  sessionId: cId,
                  waitingForDebugger: false,
                  targetInfo: {
                    targetId: cId,
                    type: meta.isChild ? 'iframe' : 'page',
                    title: meta.title,
                    url: meta.url,
                    attached: true,
                  },
                },
              });
            });
          }
        }
        return {};
      }

      case 'Target.getTargets': {
        const tree = await this.callBiDi('browsingContext.getTree', {});
        const targetInfos = (tree?.contexts ?? []).map((c: any) => ({
          targetId: c.context,
          type: c.parent ? 'iframe' : 'page',
          title: this.knownContexts.get(c.context)?.title ?? '',
          url: c.url ?? 'about:blank',
          attached: true,
        }));
        return { targetInfos };
      }

      case 'Target.attachToTarget': {
        return { sessionId: p.targetId };
      }

      case 'Target.createTarget': {
        // Always pass background: true to avoid Firefox's Windows/headless OS focus deadlock on browsingContext.create!
        const created = await this.callBiDi('browsingContext.create', { type: 'tab', background: true });
        const newCtx: string = created.context;
        if (!this.headless) {
          await this.callBiDi('browsingContext.activate', { context: newCtx }, 1000).catch(() => {});
        }
        if (p.url && p.url !== 'about:blank') {
          await this.callBiDi('browsingContext.navigate', {
            context: newCtx,
            url: p.url,
            wait: 'interactive',
          }).catch(() => {});
        }
        return { targetId: newCtx };
      }

      case 'Target.activateTarget': {
        if (p.targetId && !this.headless) {
          await this.callBiDi('browsingContext.activate', { context: p.targetId }, 1500).catch(() => {});
        }
        return {};
      }

      case 'Target.closeTarget': {
        if (p.targetId) {
          const targetId = String(p.targetId);
          await this.callBiDi('browsingContext.close', { context: targetId }).catch(() => {});
          if (this.knownContexts.delete(targetId)) {
            this.emitToMux({
              method: 'Target.detachedFromTarget',
              params: { sessionId: targetId, targetId },
            });
          }
        }
        return { success: true };
      }

      // No-op CDP enable/debugger commands not needed in BiDi (events already subscribed globally)
      case 'Page.enable':
      case 'DOM.enable':
      case 'Runtime.enable':
      case 'Network.enable':
      case 'Accessibility.enable':
      case 'Runtime.runIfWaitingForDebugger':
      case 'Debugger.resume':
      case 'Emulation.clearDeviceMetricsOverride':
      case 'Page.setDownloadBehavior':
      case 'Page.setInterceptFileChooserDialog':
      case 'Network.setExtraHTTPHeaders':
      case 'Browser.grantPermissions':
        return {};

      case 'Emulation.setGeolocationOverride': {
        await this.callBiDi('emulation.setGeolocationOverride', {
          ...(ctx ? { contexts: [ctx] } : {}),
          coordinates:
            typeof p.latitude === 'number' && typeof p.longitude === 'number'
              ? { latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy ?? 50 }
              : null,
        }).catch(() => {});
        return {};
      }

      case 'DOMSnapshot.captureSnapshot':
        return null;

      case 'Accessibility.getFullAXTree':
        return { nodes: [] };

      case 'DOM.getNodeForLocation':
        return {};

      case 'Emulation.setDeviceMetricsOverride': {
        if (ctx && p.width && p.height) {
          await this.callBiDi('browsingContext.setViewport', {
            context: ctx,
            viewport: { width: Number(p.width), height: Number(p.height) },
            ...(p.deviceScaleFactor ? { devicePixelRatio: Number(p.deviceScaleFactor) } : {}),
          }).catch(() => {});
        }
        return {};
      }

      case 'Emulation.setTimezoneOverride': {
        await this.callBiDi('emulation.setTimezoneOverride', {
          ...(ctx ? { contexts: [ctx] } : {}),
          timezone: p.timezoneId || null,
        }).catch(() => {});
        return {};
      }

      case 'Emulation.setLocaleOverride': {
        await this.callBiDi('emulation.setLocaleOverride', {
          ...(ctx ? { contexts: [ctx] } : {}),
          locale: p.locale || null,
        }).catch(() => {});
        return {};
      }

      case 'Emulation.setEmulatedMedia': {
        const colorFeat = (p.features ?? []).find((f: any) => f.name === 'prefers-color-scheme');
        if (colorFeat) {
          const scheme =
            colorFeat.value === 'dark' ? 'dark' : colorFeat.value === 'light' ? 'light' : null;
          await this.callBiDi('emulation.setMediaFeaturesOverride', {
            ...(ctx ? { contexts: [ctx] } : {}),
            features: { prefersColorScheme: scheme },
          }).catch(async () => {
            await this.callBiDi('emulation.setForcedColorsModeTheme', {
              ...(ctx ? { contexts: [ctx] } : {}),
              theme: scheme,
            }).catch(() => {});
          });
        }
        return {};
      }

      case 'Network.emulateNetworkConditions': {
        if (p.offline) {
          if (!this.offlineInterceptId) {
            const res = await this.callBiDi('network.addIntercept', {
              phases: ['beforeRequestSent'],
            }).catch(() => null);
            this.offlineInterceptId = res?.intercept;
          }
        } else if (this.offlineInterceptId) {
          const oldId = this.offlineInterceptId;
          this.offlineInterceptId = undefined;
          await this.callBiDi('network.removeIntercept', { intercept: oldId }).catch(() => {});
        }
        return {};
      }

      case 'Fetch.enable': {
        // Re-sync intercepts whenever pattern set updates so unrelated static assets stay fast!
        for (const oldId of this.activeInterceptIds) {
          await this.callBiDi('network.removeIntercept', { intercept: oldId }).catch(() => {});
        }
        this.activeInterceptIds = [];

        const rawPatterns: Array<{ urlPattern?: string; requestStage?: 'Request' | 'Response' }> = Array.isArray(
          p.patterns
        )
          ? p.patterns
          : [{ urlPattern: '*', requestStage: 'Request' }];

        const byPhase = new Map<'beforeRequestSent' | 'responseStarted', string[]>();
        for (const item of rawPatterns) {
          const phase = item.requestStage === 'Response' ? 'responseStarted' : 'beforeRequestSent';
          const list = byPhase.get(phase) ?? [];
          list.push(String(item.urlPattern ?? '*').trim());
          byPhase.set(phase, list);
        }

        for (const [phase, pats] of byPhase.entries()) {
          const bidiUrlPatterns: Array<Record<string, string>> = [];
          let canScope = pats.length > 0;
          for (const pat of pats) {
            if (!pat || pat === '*' || pat === '**') {
              canScope = false;
              break;
            }
            const pathOnly = /^\*\/([^?*]+)$/.exec(pat);
            if (pathOnly) {
              bidiUrlPatterns.push({ type: 'pattern', pathname: `/${pathOnly[1]}` });
            } else if (/^https?:\/\/[^*]+$/i.test(pat)) {
              bidiUrlPatterns.push({ type: 'string', pattern: pat });
            } else {
              canScope = false;
              break;
            }
          }
          const res = await this.callBiDi('network.addIntercept', {
            phases: [phase],
            ...(canScope && bidiUrlPatterns.length > 0 ? { urlPatterns: bidiUrlPatterns } : {}),
          }).catch(() => this.callBiDi('network.addIntercept', { phases: [phase] }));
          if (res?.intercept) {
            this.activeInterceptIds.push(res.intercept);
          }
        }
        return {};
      }

      case 'Fetch.disable': {
        for (const oldId of this.activeInterceptIds) {
          await this.callBiDi('network.removeIntercept', { intercept: oldId }).catch(() => {});
        }
        this.activeInterceptIds = [];
        return {};
      }

      case 'Fetch.continueRequest': {
        if (this.offlineInterceptId) {
          await this.callBiDi('network.failRequest', { request: p.requestId }).catch(() => {});
          return {};
        }
        await this.callBiDi('network.continueRequest', { request: p.requestId }).catch(() => {});
        return {};
      }

      case 'Fetch.continueResponse': {
        await this.callBiDi('network.continueResponse', { request: p.requestId }).catch(() => {});
        return {};
      }

      case 'Fetch.getResponseBody': {
        if (!this.dataCollectorId || !p.requestId) {
          return { body: '', base64Encoded: false };
        }
        const dataRes = await this.callBiDi('network.getData', {
          dataType: 'response',
          collector: this.dataCollectorId,
          request: p.requestId,
        }).catch(() => null);
        const bytes = dataRes?.bytes;
        if (!bytes) return { body: '', base64Encoded: false };
        return {
          body: String(bytes.value ?? ''),
          base64Encoded: bytes.type === 'base64',
        };
      }

      case 'Fetch.failRequest': {
        await this.callBiDi('network.failRequest', { request: p.requestId }).catch(() => {});
        return {};
      }

      case 'Fetch.fulfillRequest': {
        const headers = (p.responseHeaders ?? []).map((h: { name: string; value: string }) => ({
          name: h.name,
          value: { type: 'string', value: String(h.value) },
        }));
        const b64Body = String(p.body ?? '');
        if (p.requestId) {
          this.mockedBodies.set(
            String(p.requestId),
            Buffer.from(b64Body, 'base64').toString('utf8')
          );
          if (this.mockedBodies.size > 100) {
            const oldestKey = this.mockedBodies.keys().next().value;
            if (oldestKey !== undefined) this.mockedBodies.delete(oldestKey);
          }
        }
        await this.callBiDi('network.provideResponse', {
          request: p.requestId,
          statusCode: Number(p.responseCode ?? 200),
          headers,
          body: { type: 'base64', value: b64Body },
        });
        return {};
      }

      case 'DOM.setFileInputFiles': {
        if (!ctx || !p.bpId || !Array.isArray(p.files)) {
          throw new Error('Firefox BiDi input.setFiles requires ctx, bpId, and files[]');
        }
        // Resolve live DOM node sharedId inside Gecko without Base64 serialization overhead!
        const nodeEval = await this.callBiDi('script.evaluate', {
          expression: `(() => {
            const el = window.__bp.getElementById(${Number(p.bpId)});
            if (el instanceof HTMLInputElement && el.type === 'file') return el;
            return el ? el.querySelector('input[type="file"]') : null;
          })()`,
          target: { context: ctx },
          awaitPromise: false,
          resultOwnership: 'root',
        });
        const sharedId = nodeEval?.result?.sharedId;
        if (!sharedId) {
          throw new Error('Target is not a native <input type="file">');
        }
        await this.callBiDi('input.setFiles', {
          context: ctx,
          element: { sharedId },
          files: p.files,
        });
        return {};
      }

      case 'Page.navigate': {
        if (!ctx) throw new Error('Missing browsingContext sessionId for Page.navigate');
        const nav = await this.callBiDi('browsingContext.navigate', {
          context: ctx,
          url: p.url,
          wait: 'complete',
        });
        const meta = this.knownContexts.get(ctx);
        if (meta && p.url) meta.url = p.url;
        return { frameId: ctx, loaderId: nav?.navigation };
      }

      case 'Page.reload': {
        if (!ctx) throw new Error('Missing context for Page.reload');
        await this.callBiDi('browsingContext.reload', {
          context: ctx,
          ignoreCache: Boolean(p.ignoreCache),
          wait: 'complete',
        });
        return {};
      }

      case 'Page.getNavigationHistory': {
        // Expose simplified 3-slot virtual history so back/forward works via traverseHistory
        return {
          currentIndex: 1,
          entries: [{ id: -1 }, { id: 0 }, { id: 1 }],
        };
      }

      case 'Page.navigateToHistoryEntry': {
        if (ctx && typeof p.entryId === 'number' && p.entryId !== 0) {
          await this.callBiDi('browsingContext.traverseHistory', {
            context: ctx,
            delta: p.entryId,
          });
        }
        return {};
      }

      case 'Page.addScriptToEvaluateOnNewDocument': {
        const src = String(p.source ?? '');
        if (src && !this.preloadSources.includes(src)) {
          this.preloadSources.push(src);
          await this.callBiDi('script.addPreloadScript', {
            functionDeclaration: `() => { ${src}\n }`,
          }).catch(() => {});
        }
        return { identifier: String(this.preloadSources.length) };
      }

      case 'Runtime.evaluate': {
        if (!ctx) throw new Error('Missing context for Runtime.evaluate');
        const evalRes = await this.callBiDi('script.evaluate', {
          expression: String(p.expression ?? ''),
          target: { context: ctx },
          awaitPromise: Boolean(p.awaitPromise),
          resultOwnership: 'none',
          serializationOptions: {
            maxObjectDepth: 25,
            maxDomDepth: 0,
          },
        });

        if (evalRes.type === 'exception') {
          return {
            exceptionDetails: {
              text: evalRes.exceptionDetails?.text ?? 'Evaluation exception in Firefox',
            },
          };
        }

        const val = deserializeBiDiValue(evalRes.result);
        if (val && typeof val === 'object' && typeof val.title === 'string' && typeof val.url === 'string') {
          const prev = this.knownContexts.get(ctx);
          this.knownContexts.set(ctx, {
            ...prev,
            url: val.url,
            title: val.title,
          });
        }
        return { result: { value: val } };
      }

      case 'Page.captureScreenshot': {
        if (!ctx) throw new Error('Missing context for captureScreenshot');
        // Firefox BiDi guarantees lossless PNG & JPEG canvas encoding across all platforms
        const mimeType = p.format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const shot = await this.callBiDi('browsingContext.captureScreenshot', {
          context: ctx,
          format: { type: mimeType },
        });
        return { data: shot.data };
      }

      case 'Page.handleJavaScriptDialog': {
        if (ctx) {
          await this.callBiDi('browsingContext.handleUserPrompt', {
            context: ctx,
            accept: p.accept !== false,
            ...(p.promptText !== undefined ? { userText: String(p.promptText) } : {}),
          }).catch(() => {});
        }
        return {};
      }

      case 'Input.dispatchMouseEvent': {
        if (!ctx) return {};
        const x = Math.round(Number(p.x ?? this.lastMousePos.x));
        const y = Math.round(Number(p.y ?? this.lastMousePos.y));
        this.lastMousePos = { x, y };
        const btnCode = p.button === 'right' ? 2 : p.button === 'middle' ? 1 : 0;

        if (p.type === 'dblclick') {
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [
              {
                type: 'pointer',
                id: 'bp-mouse',
                parameters: { pointerType: 'mouse' },
                actions: [
                  { type: 'pointerMove', x, y, duration: 0 },
                  { type: 'pointerDown', button: btnCode },
                  { type: 'pointerUp', button: btnCode },
                  { type: 'pointerDown', button: btnCode },
                  { type: 'pointerUp', button: btnCode },
                ],
              },
            ],
          });
        } else if (p.type === 'mouseMoved') {
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [
              {
                type: 'pointer',
                id: 'bp-mouse',
                parameters: { pointerType: 'mouse' },
                actions: [{ type: 'pointerMove', x, y, duration: 0 }],
              },
            ],
          });
        } else if (p.type === 'mousePressed') {
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [
              {
                type: 'pointer',
                id: 'bp-mouse',
                parameters: { pointerType: 'mouse' },
                actions: [
                  { type: 'pointerMove', x, y, duration: 0 },
                  { type: 'pointerDown', button: btnCode },
                ],
              },
            ],
          });
        } else if (p.type === 'mouseReleased') {
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [
              {
                type: 'pointer',
                id: 'bp-mouse',
                parameters: { pointerType: 'mouse' },
                actions: [{ type: 'pointerUp', button: btnCode }],
              },
            ],
          });
        } else if (p.type === 'mouseWheel') {
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [
              {
                type: 'wheel',
                id: 'bp-wheel',
                actions: [
                  {
                    type: 'scroll',
                    x,
                    y,
                    deltaX: Math.round(Number(p.deltaX ?? 0)),
                    deltaY: Math.round(Number(p.deltaY ?? 0)),
                    duration: 0,
                  },
                ],
              },
            ],
          });
        }
        return {};
      }

      case 'Input.dispatchKeyEvent': {
        if (!ctx) return {};
        if (p.type === 'char') return {}; // Already handled via keyDown/keyUp in BiDi

        const rawKey = String(p.key ?? '');
        const bidiKey = translateBiDiKey(rawKey);
        if (!bidiKey) return {};

        const modifiers = Number(p.modifiers ?? 0);
        // Decode full CDP modifier bitmask: Alt=1, Control=2, Meta=4, Shift=8
        const modKeys: string[] = [];
        if ((modifiers & 1) !== 0) modKeys.push(BIDI_SPECIAL_KEYS.Alt);
        if ((modifiers & 2) !== 0) modKeys.push(BIDI_SPECIAL_KEYS.Control);
        if ((modifiers & 4) !== 0) modKeys.push(BIDI_SPECIAL_KEYS.Meta);
        if ((modifiers & 8) !== 0) modKeys.push(BIDI_SPECIAL_KEYS.Shift);

        if (p.type === 'keyDown' || p.type === 'rawKeyDown') {
          const actions: any[] = [];
          for (const mk of modKeys) actions.push({ type: 'keyDown', value: mk });
          actions.push({ type: 'keyDown', value: bidiKey });
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [{ type: 'key', id: 'bp-kbd', actions }],
          });
        } else if (p.type === 'keyUp') {
          const actions: any[] = [{ type: 'keyUp', value: bidiKey }];
          for (let i = modKeys.length - 1; i >= 0; i--) {
            actions.push({ type: 'keyUp', value: modKeys[i] });
          }
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [{ type: 'key', id: 'bp-kbd', actions }],
          });
        }
        return {};
      }

      case 'Input.insertText': {
        if (!ctx) return {};
        const text = String(p.text ?? '');
        const keyActions: any[] = [];
        for (const ch of text) {
          keyActions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
        }
        if (keyActions.length > 0) {
          await this.callBiDi('input.performActions', {
            context: ctx,
            actions: [{ type: 'key', id: 'bp-kbd', actions: keyActions }],
          });
        }
        return {};
      }

      case 'Network.getResponseBody': {
        if (p.requestId && this.mockedBodies.has(String(p.requestId))) {
          const cached = this.mockedBodies.get(String(p.requestId))!;
          this.mockedBodies.delete(String(p.requestId));
          return { body: cached, base64Encoded: false };
        }
        if (!this.dataCollectorId || !p.requestId) {
          return { body: '', base64Encoded: false };
        }
        const dataRes = await this.callBiDi('network.getData', {
          dataType: 'response',
          collector: this.dataCollectorId,
          request: p.requestId,
        });
        const bytes = dataRes?.bytes;
        if (!bytes) return { body: '', base64Encoded: false };
        return {
          body: String(bytes.value ?? ''),
          base64Encoded: bytes.type === 'base64',
        };
      }

      case 'Network.getAllCookies': {
        const res = await this.callBiDi('storage.getCookies', {});
        const cookies = (res?.cookies ?? []).map((c: any) => ({
          name: c.name,
          value: c.value?.type === 'base64' ? Buffer.from(c.value.value, 'base64').toString('utf8') : c.value?.value ?? '',
          domain: c.domain,
          path: c.path ?? '/',
          httpOnly: Boolean(c.httpOnly),
          secure: Boolean(c.secure),
          ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        }));
        return { cookies };
      }

      case 'Network.setCookies': {
        for (const c of p.cookies ?? []) {
          await this.callBiDi('storage.setCookie', {
            cookie: {
              name: c.name,
              value: { type: 'string', value: String(c.value ?? '') },
              domain: String(c.domain ?? 'localhost').replace(/^\./, ''),
              path: c.path ?? '/',
              httpOnly: Boolean(c.httpOnly),
              secure: Boolean(c.secure),
            },
          }).catch(() => {});
        }
        return {};
      }

      case 'Network.clearBrowserCookies': {
        await this.callBiDi('storage.deleteCookies', {}).catch(() => {});
        return {};
      }

      case 'Network.deleteCookies': {
        await this.callBiDi('storage.deleteCookies', {
          filter: {
            ...(p.name ? { name: p.name } : {}),
            ...(p.domain ? { domain: p.domain } : {}),
          },
        }).catch(() => {});
        return {};
      }

      default:
        return {};
    }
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
    for (const p of this.pendingBiDi.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Closing BiDi transport'));
    }
    this.pendingBiDi.clear();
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
      }, 400);
    });
  }
}
