import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActionActuator } from '../actuation/actuator.js';
import { GuardedBatchRunner } from '../actuation/batch-runner.js';
import { NetworkMocker } from '../causal/mocker.js';
import { TrajectoryReporter } from '../causal/reporter.js';
import { TelemetryMonitor } from '../causal/telemetry.js';
import { launchManagedFirefox } from '../bidi/firefox-launcher.js';
import { attachExistingBrowser } from '../cdp/connector.js';
import { getBrowserPilotHome, launchManagedBrowser } from '../cdp/launcher.js';
import type { CdpMultiplexer, CdpSession } from '../cdp/multiplexer.js';
import { INPAGE_BUNDLE_SOURCE } from '../inpage/generated-bundle.js';
import { PerceptionEngine } from '../perception/fusion.js';
import { computeNodePngDiff, cropPngBuffer } from '../perception/visual-diff.js';
import { BpError } from '../protocol/errors.js';
import type {
  ActionCommand,
  ActionPace,
  ActionReceipt,
  AssertOptions,
  AssertResult,
  BatchReceipt,
  ConsoleLogEntry,
  DialogPolicy,
  EmulationOptions,
  MockRuleInfo,
  MockRuleInput,
  NetworkRecord,
  ResolvedTargetMeta,
  SessionAttachParams,
  SessionOpenParams,
  VisualDiffResult,
  WebSocketFrameEntry,
} from '../protocol/ipc.js';
import type { Rect, SnapshotOptions, SnapshotResult } from '../protocol/snapshot.js';

export interface StorageStateFile {
  cookies: any[];
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
    sessionStorage: Array<{ name: string; value: string }>;
  }>;
}

/**
 * High-level orchestrator for a persistent interactive browser session.
 * Coordinates CDP Multiplexer, 4-Way Perception, Physical Actuation, Guarded Micro-Batches,
 * Causal Verification, Full-Stack Telemetry, Multi-Tab routing, and Visual Reporting.
 */
export class BrowserSession {
  public readonly id: string;
  public readonly mode: 'managed' | 'attached';
  public readonly role: string;
  public readonly mux: CdpMultiplexer;
  public readonly perception: PerceptionEngine;
  public readonly telemetry: TelemetryMonitor;
  public readonly mocker: NetworkMocker;
  public readonly actuator: ActionActuator;
  public readonly batchRunner: GuardedBatchRunner;
  public readonly reporter: TrajectoryReporter;

  private activePageSession?: CdpSession;
  private readonly initializedSessions = new WeakSet<CdpSession>();
  private readonly downloadDir: string;
  private readonly baselineDir: string;
  private readonly cleanupFn: () => Promise<void>;
  private readonly viewport?: { width: number; height: number };
  private readonly applyViewportEmulation: boolean;
  private readonly ignoreHTTPSErrors: boolean;
  private closed = false;

  private constructor(params: {
    id: string;
    mode: 'managed' | 'attached';
    role: string;
    mux: CdpMultiplexer;
    cleanupFn: () => Promise<void>;
    downloadDir?: string;
    baselineDir?: string;
    viewport?: { width: number; height: number };
    applyViewportEmulation?: boolean;
    ignoreHTTPSErrors?: boolean;
    enableLiveHud?: boolean;
    pace?: ActionPace;
    softErrorRules?: SessionOpenParams['softErrorRules'];
    telemetryIgnorePatterns?: string[];
    readyTimeoutMs?: number;
  }) {
    this.id = params.id;
    this.mode = params.mode;
    this.role = params.role;
    this.mux = params.mux;
    this.cleanupFn = params.cleanupFn;
    this.viewport = params.viewport;
    this.applyViewportEmulation = Boolean(params.applyViewportEmulation);
    this.ignoreHTTPSErrors = params.ignoreHTTPSErrors !== false;
    const safeId = params.id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const bpHome = getBrowserPilotHome();
    this.downloadDir = params.downloadDir ?? path.join(bpHome, 'downloads', safeId);
    this.baselineDir = params.baselineDir ?? path.join(bpHome, 'baselines');
    if (this.mode === 'managed') {
      fs.mkdirSync(this.downloadDir, { recursive: true });
    }
    fs.mkdirSync(this.baselineDir, { recursive: true });

    this.perception = new PerceptionEngine();
    this.telemetry = new TelemetryMonitor(params.softErrorRules, params.telemetryIgnorePatterns);
    this.mocker = new NetworkMocker();
    this.actuator = new ActionActuator(
      this.mux,
      this.perception,
      this.telemetry,
      params.enableLiveHud ?? true,
      params.pace,
      params.readyTimeoutMs ?? 0
    );
    this.batchRunner = new GuardedBatchRunner(this.mux, this.perception, this.actuator);
    this.reporter = new TrajectoryReporter();

    this.mux.on('targetAttached', (sub: CdpSession) => {
      const tType = sub.targetInfo?.type;
      if (tType === 'page' || tType === 'iframe') {
        void this.initializeTargetSession(sub).catch(() => {});
        if (tType === 'page' && !this.activePageSession) {
          this.activePageSession = sub;
        }
      } else {
        // Immediately unpause service_worker / worker / other targets if auto-attached
        sub.send('Runtime.runIfWaitingForDebugger').catch(() => {});
      }
    });

    this.mux.on('targetDetached', (sub: CdpSession) => {
      if (this.activePageSession === sub) {
        const remaining = this.mux.getPageSessions();
        this.activePageSession = remaining[remaining.length - 1];
      }
    });
  }

  static async launch(params: SessionOpenParams = {}): Promise<BrowserSession> {
    const id = params.sessionId ?? params.role ?? 'default';
    const role = params.role ?? id;
    const explicitViewport = params.viewport !== undefined;
    const isHeadless = Boolean(params.headless);
    const viewport = params.viewport ?? (isHeadless ? { width: 1440, height: 900 } : undefined);
    const launched =
      params.browserChannel === 'firefox'
        ? await launchManagedFirefox({ ...params, sessionId: id, role, viewport })
        : await launchManagedBrowser({ ...params, sessionId: id, role, viewport });

    const session = new BrowserSession({
      id,
      mode: 'managed',
      role,
      mux: launched.mux,
      cleanupFn: launched.close,
      downloadDir: launched.downloadDir,
      baselineDir: params.baselineDir,
      viewport,
      // Only override device metrics in headless mode or when caller explicitly specifies a custom viewport.
      // Never distort native responsive window dimensions or trigger InspectorOverlay in normal headed mode!
      applyViewportEmulation: isHeadless || explicitViewport,
      ignoreHTTPSErrors: params.ignoreHTTPSErrors !== false,
      enableLiveHud: !isHeadless,
      pace: params.pace,
      softErrorRules: params.softErrorRules,
      telemetryIgnorePatterns: params.telemetryIgnorePatterns,
      readyTimeoutMs: params.readyTimeoutMs,
    });

    await session.bootstrapTargets();

    if (params.url) {
      await session.act({ op: 'goto', value: params.url, expectEffect: false });
    }

    return session;
  }

  static async attach(
    params: SessionAttachParams,
    extensionRelayWsUrl?: string
  ): Promise<BrowserSession> {
    const id = params.sessionId ?? 'live';
    const attached = await attachExistingBrowser(params, extensionRelayWsUrl);

    const session = new BrowserSession({
      id,
      mode: 'attached',
      role: 'attached',
      mux: attached.mux,
      cleanupFn: attached.detach,
      pace: params.pace,
      softErrorRules: params.softErrorRules,
      telemetryIgnorePatterns: params.telemetryIgnorePatterns,
      readyTimeoutMs: params.readyTimeoutMs,
    });

    await session.bootstrapTargets(params.targetUrlFilter);
    return session;
  }

  private async bootstrapTargets(urlFilter?: string): Promise<void> {
    // Only redirect browser downloads in managed sessions — never hijack the user's daily Chrome downloads in attach mode!
    this.telemetry.attachRootSession(
      this.mux.rootSession,
      this.mode === 'managed' ? this.downloadDir : undefined
    );
    if (this.mode === 'managed') {
      await this.mux.rootSession
        .send('Browser.setDownloadBehavior', {
          behavior: 'allowAndName',
          downloadPath: path.resolve(this.downloadDir),
          eventsEnabled: true,
        })
        .catch(() => {});
    }
    await this.mux.rootSession.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
    await this.mux.rootSession
      .send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      })
      .catch(() => {});

    // Give autoAttach 40ms to populate existing page targets; if none attached (e.g. Chrome attach), attach explicitly
    await new Promise((r) => setTimeout(r, 40));

    let pageSessions = this.mux.getPageSessions();
    if (pageSessions.length === 0) {
      const { targetInfos = [] } = await this.mux.rootSession
        .send<{ targetInfos: any[] }>('Target.getTargets')
        .catch(() => ({ targetInfos: [] }));

      const pages = targetInfos.filter(
        (t) =>
          t.type === 'page' &&
          !String(t.url ?? '').startsWith('devtools://') &&
          !String(t.url ?? '').startsWith('chrome-extension://')
      );

      if (pages.length === 0) {
        const created = await this.mux.rootSession.send<{ targetId: string }>('Target.createTarget', {
          url: 'about:blank',
        });
        const attached = await this.mux.rootSession.send<{ sessionId: string }>('Target.attachToTarget', {
          targetId: created.targetId,
          flatten: true,
        });
        const s = this.mux.getOrCreateSession(attached.sessionId, {
          targetId: created.targetId,
          type: 'page',
          title: '',
          url: 'about:blank',
          attached: true,
        });
        pageSessions = [s];
      } else {
        for (const p of pages) {
          const attached = await this.mux.rootSession
            .send<{ sessionId: string }>('Target.attachToTarget', {
              targetId: p.targetId,
              flatten: true,
            })
            .catch(() => null);
          if (attached?.sessionId) {
            this.mux.getOrCreateSession(attached.sessionId, p);
          }
        }
        pageSessions = this.mux.getPageSessions();
      }
    }

    if (urlFilter) {
      const matched = pageSessions.find((s) => s.targetInfo?.url.includes(urlFilter));
      this.activePageSession = matched ?? pageSessions[0];
    } else {
      const nonBlank = pageSessions.find((s) => s.targetInfo?.url && s.targetInfo.url !== 'about:blank');
      this.activePageSession = nonBlank ?? pageSessions[0];
    }

    for (const ps of pageSessions) {
      await this.initializeTargetSession(ps);
    }
  }

  private async initializeTargetSession(sub: CdpSession): Promise<void> {
    if (this.initializedSessions.has(sub)) return;
    this.initializedSessions.add(sub);

    const isPage = sub.targetInfo?.type === 'page';

    // Defensive guard: if Debugger ever pauses (e.g. accidental `debugger;` statement in app code),
    // immediately resume so the renderer never freezes with Chromium's yellow InspectorOverlay!
    sub.on('Debugger.paused', () => {
      sub.send('Debugger.resume').catch(() => {});
    });

    try {
      await Promise.all([
        sub.send('Page.enable').catch(() => {}),
        sub.send('DOM.enable').catch(() => {}),
        sub.send('Runtime.enable').catch(() => {}),
        sub.send('Network.enable', { maxPostDataSize: 65536 }).catch(() => {}),
        sub.send('Accessibility.enable').catch(() => {}),
        ...(this.ignoreHTTPSErrors && !this.mux.isBiDi
          ? [sub.send('Security.setIgnoreCertificateErrors', { ignore: true }).catch(() => {})]
          : []),
      ]);

      if (isPage) {
        // Enable autoAttach ONLY for child OOP iframes on page sessions (filter out workers/popups already handled at root)
        await sub
          .send('Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: 'iframe', exclude: false }, { exclude: true }],
          })
          .catch(() => {});

        if (this.mode === 'managed' && this.applyViewportEmulation && this.viewport) {
          await sub
            .send('Emulation.setDeviceMetricsOverride', {
              width: this.viewport.width,
              height: this.viewport.height,
              deviceScaleFactor: 1,
              mobile: false,
            })
            .catch(() => {});
        } else {
          await sub.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
        }
      }

      if (INPAGE_BUNDLE_SOURCE) {
        await sub
          .send('Page.addScriptToEvaluateOnNewDocument', {
            source: INPAGE_BUNDLE_SOURCE,
          })
          .catch(() => {});
        await sub
          .send('Runtime.evaluate', {
            expression: INPAGE_BUNDLE_SOURCE,
            awaitPromise: false,
          })
          .catch(() => {});
      }

      this.telemetry.attachSession(sub, isPage ? this.downloadDir : undefined);
      if (isPage) {
        await this.mocker.ensureSessionInterception(sub);
      }
    } finally {
      // Always unpause target if Chromium placed it in waitingForDebugger state (e.g. window.open popups!)
      await sub.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    }
  }

  getActivePage(): CdpSession {
    if (!this.activePageSession) {
      const pages = this.mux.getPageSessions();
      if (pages.length > 0) {
        this.activePageSession = pages[pages.length - 1];
      }
    }
    if (!this.activePageSession) {
      throw new BpError('BROWSER_NOT_CONNECTED', `Session "${this.id}" has no active page tab`);
    }
    return this.activePageSession;
  }

  async observe(options: SnapshotOptions = {}): Promise<SnapshotResult> {
    const page = this.getActivePage();
    await this.initializeTargetSession(page);
    return this.perception.captureSnapshot(this.mux, page, options);
  }

  async act(cmd: ActionCommand, recordScreenshot = false): Promise<ActionReceipt> {
    const page = this.getActivePage();
    await this.initializeTargetSession(page);
    const tabsBefore = new Set(
      this.mux.getPageSessions().map((p) => p.targetInfo?.targetId).filter(Boolean)
    );

    const receipt = await this.actuator.execute(page, cmd);

    // Detect if action opened a new popup tab (e.g. window.open Preview) and surface it in formatted receipt!
    const newPopupTabs = this.mux
      .getPageSessions()
      .map((p, idx) => ({ idx, info: p.targetInfo }))
      .filter((item) => item.info?.targetId && !tabsBefore.has(item.info.targetId));

    if (newPopupTabs.length > 0) {
      if (!receipt.causal.signals.includes('url_changed')) {
        receipt.causal.signals.push('url_changed');
      }
      receipt.causal.verified = true;
      if (receipt.status === 'NO_EFFECT') {
        receipt.status = 'OK';
        receipt.ok = true;
      }
      const popupLines = newPopupTabs
        .map(
          (p) =>
            `[Popup Tab Opened] index=${p.idx} | "${p.info?.title || 'Loading...'}" | ${p.info?.url || 'about:blank'} (use switch_tab to inspect)`
        )
        .join('\n');
      receipt.formatted = `${popupLines}\n${receipt.formatted}`;
    }

    let shotB64: string | undefined;
    if (recordScreenshot || !receipt.ok) {
      await page.send('Runtime.evaluate', { expression: 'window.__bp?.setHudVisibility(false)' }).catch(() => {});
      const shot = await page
        .send<{ data: string }>('Page.captureScreenshot', { format: 'webp', quality: 75 })
        .catch(() => null);
      await page.send('Runtime.evaluate', { expression: 'window.__bp?.setHudVisibility(true)' }).catch(() => {});
      shotB64 = shot?.data;
    }
    this.reporter.recordAction(receipt, shotB64);
    return receipt;
  }

  async batch(steps: ActionCommand[]): Promise<BatchReceipt> {
    const page = this.getActivePage();
    await this.initializeTargetSession(page);
    const batchRes = await this.batchRunner.runBatch(page, steps);
    for (const sr of batchRes.stepReceipts) {
      this.reporter.recordAction(sr);
    }
    return batchRes;
  }

  async assert(options: AssertOptions): Promise<AssertResult> {
    const pollTimeout = options.timeoutMs && options.timeoutMs > 0 ? Math.min(60_000, options.timeoutMs) : 0;
    const deadline = Date.now() + pollTimeout;

    let res: AssertResult;
    let assertTarget: ResolvedTargetMeta | undefined;

    while (true) {
      const attempt = await this.evaluateAssertOnce(options);
      res = attempt.result;
      assertTarget = attempt.assertTarget;
      if (res.passed || Date.now() >= deadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    this.reporter.recordAssertion(res, options, assertTarget);
    return res;
  }

  private async evaluateAssertOnce(
    options: AssertOptions
  ): Promise<{ result: AssertResult; assertTarget?: ResolvedTargetMeta }> {
    const snap = await this.observe({ full: true });
    const checks: AssertResult['checks'] = [];

    if (options.visibleText) {
      const needle = options.visibleText.toLowerCase();
      const found = snap.nodes.some(
        (n) =>
          !n.occluded &&
          (n.name.toLowerCase().includes(needle) || (n.value ?? '').toLowerCase().includes(needle))
      );
      checks.push({
        name: 'visibleText',
        passed: found,
        detail: found
          ? `Found visible text matching "${options.visibleText}"`
          : `Visible text "${options.visibleText}" NOT found on page`,
      });
    }

    if (options.hiddenText) {
      const needle = options.hiddenText.toLowerCase();
      // Check across the ENTIRE rendered page (not just viewport) so offscreen visible text isn't falsely treated as hidden!
      const stillVisible = snap.nodes.some(
        (n) =>
          !n.occluded &&
          (n.name.toLowerCase().includes(needle) || (n.value ?? '').toLowerCase().includes(needle))
      );
      checks.push({
        name: 'hiddenText',
        passed: !stillVisible,
        detail: !stillVisible
          ? `Confirmed "${options.hiddenText}" is not visible`
          : `Text "${options.hiddenText}" is unexpectedly still visible`,
      });
    }

    if (options.urlIncludes) {
      const ok = snap.url.includes(options.urlIncludes);
      checks.push({
        name: 'urlIncludes',
        passed: ok,
        detail: ok
          ? `Current URL "${snap.url}" includes "${options.urlIncludes}"`
          : `Current URL "${snap.url}" does not include "${options.urlIncludes}"`,
      });
    }

    if (options.ref) {
      const node = snap.nodes.find((n) => n.ref === options.ref);
      if (!node) {
        checks.push({
          name: `ref(${options.ref})`,
          passed: false,
          detail: `Element ${options.ref} not found`,
        });
      } else {
        if (options.expectedValue !== undefined) {
          const valOk = (node.value ?? '') === options.expectedValue;
          checks.push({
            name: `${options.ref}.value`,
            passed: valOk,
            detail: `Expected "${options.expectedValue}", actual "${node.value ?? ''}"`,
          });
        }
        if (options.expectedState) {
          let stateOk = false;
          switch (options.expectedState) {
            case 'disabled':
              stateOk = Boolean(node.states.disabled);
              break;
            case 'enabled':
              stateOk = !node.states.disabled;
              break;
            case 'checked':
              stateOk = node.states.checked === true;
              break;
            case 'unchecked':
              stateOk = !node.states.checked;
              break;
            case 'visible':
              stateOk = !node.occluded;
              break;
          }
          checks.push({
            name: `${options.ref}.state(${options.expectedState})`,
            passed: stateOk,
            detail: stateOk
              ? `${options.ref} is ${options.expectedState}`
              : `${options.ref} is NOT ${options.expectedState}`,
          });
        }
      }
    }

    const anomalies = this.telemetry.getAllAnomalies();
    if (options.noNetworkErrors) {
      const ok = anomalies.network.length === 0;
      checks.push({
        name: 'noNetworkErrors',
        passed: ok,
        detail: ok
          ? '0 HTTP/Soft API errors recorded'
          : `${anomalies.network.length} API error(s): ${anomalies.network.map((a) => a.summary).join('; ')}`,
      });
    }

    if (options.noConsoleErrors) {
      const errs = anomalies.console.filter((c) => c.level === 'error' || c.level === 'uncaught');
      const ok = errs.length === 0;
      checks.push({
        name: 'noConsoleErrors',
        passed: ok,
        detail: ok
          ? '0 Console/Uncaught errors recorded'
          : `${errs.length} Console error(s): ${errs.map((e) => e.text).join('; ')}`,
      });
    }

    if (options.noUiAnomalies) {
      const uiErrs = snap.uiAnomalies ?? [];
      const ok = uiErrs.length === 0;
      checks.push({
        name: 'noUiAnomalies',
        passed: ok,
        detail: ok
          ? '0 UI rendering smells detected (clean template text, images, layout)'
          : `${uiErrs.length} UI anomaly(ies): ${uiErrs.map((u) => `[${u.kind}] ${u.detail}`).join('; ')}`,
      });
    }

    if (options.downloadedFile) {
      const dl = await this.waitForDownloadedFile(options.downloadedFile, 14_000);
      checks.push({
        name: `downloadedFile(${options.downloadedFile})`,
        passed: Boolean(dl),
        detail: dl
          ? `Downloaded "${dl.fileName}" (${dl.size} bytes) at ${dl.filePath}`
          : `No completed non-empty download matching "${options.downloadedFile}" in ${this.downloadDir}`,
      });
    }

    if (options.visualBaseline) {
      const maxPct = options.maxDiffPercent ?? 0.5;
      const vdiff = await this.diffBaseline(
        options.visualBaseline,
        options.diffOutPath,
        options.maskRefs,
        {
          fullPage: Boolean(options.fullPageVisual),
          visualRef: options.visualRef,
          ignoreAntialiasing: options.ignoreAntialiasing !== false,
        }
      );
      const ok = vdiff.diffPercent <= maxPct;
      checks.push({
        name: `visualBaseline(${options.visualBaseline})`,
        passed: ok,
        detail: `Pixel diff ${vdiff.diffPercent}% (${vdiff.diffPixels}/${vdiff.totalPixels} px, threshold <= ${maxPct}%)${
          vdiff.diffImagePath ? ` -> ${vdiff.diffImagePath}` : ''
        }`,
      });
    }

    if (options.maxApiLatencyMs !== undefined) {
      const slowest = this.telemetry.getSlowestApiRequest();
      const ok = !slowest || slowest.durationMs <= options.maxApiLatencyMs;
      checks.push({
        name: `maxApiLatencyMs(${options.maxApiLatencyMs}ms)`,
        passed: ok,
        detail: slowest
          ? `Slowest API: ${slowest.method} ${slowest.url} took ${slowest.durationMs}ms (limit ${options.maxApiLatencyMs}ms)`
          : 'No API requests recorded',
      });
    }

    if (options.maxCls !== undefined) {
      const actualCls = snap.perfMetrics?.cls ?? 0;
      const ok = actualCls <= options.maxCls;
      checks.push({
        name: `maxCls(${options.maxCls})`,
        passed: ok,
        detail: `Cumulative Layout Shift CLS=${actualCls} (limit <= ${options.maxCls})`,
      });
    }

    if (options.maxLcpMs !== undefined) {
      const actualLcp = snap.perfMetrics?.lcpMs;
      const ok = actualLcp === undefined || actualLcp <= options.maxLcpMs;
      checks.push({
        name: `maxLcpMs(${options.maxLcpMs}ms)`,
        passed: ok,
        detail:
          actualLcp !== undefined
            ? `Largest Contentful Paint LCP=${actualLcp}ms (limit <= ${options.maxLcpMs}ms)`
            : 'LCP not reported by browser yet',
      });
    }

    const passed = checks.length > 0 && checks.every((c) => c.passed);
    const lines = [
      `[Assert] ${passed ? 'PASS' : 'FAIL'}${options.note ? ` (${options.note})` : ''}`,
      ...checks.map((c) => `  ${c.passed ? '[OK]' : '[FAIL]'} ${c.name}: ${c.detail}`),
    ];

    const result: AssertResult = {
      passed,
      checks,
      formatted: lines.join('\n'),
    };

    let assertTarget: ResolvedTargetMeta | undefined;
    if (options.ref) {
      const found = snap.nodes.find((n) => n.ref === options.ref);
      if (found) {
        assertTarget = {
          ref: found.ref,
          tag: found.tag,
          inputType: found.inputType,
          role: found.role,
          name: found.name,
          domId: found.domId,
          testId: found.testId,
          placeholder: found.placeholder,
          interactiveSource: found.interactiveSource,
          ordinal: found.ordinal,
          ...(found.framePath ? { framePath: found.framePath } : {}),
        };
      }
    }

    return { result, assertTarget };
  }

  listTabs(): Array<{ index: number; targetId: string; title: string; url: string; active: boolean }> {
    const pages = this.mux.getPageSessions();
    return pages.map((p, idx) => ({
      index: idx,
      targetId: p.targetInfo?.targetId ?? '',
      title: p.targetInfo?.title ?? '',
      url: p.targetInfo?.url ?? '',
      active: p === this.activePageSession,
    }));
  }

  async switchTab(indexOrQuery: number | string): Promise<{ index: number; url: string; title: string }> {
    const pages = this.mux.getPageSessions();
    let chosenIdx = -1;
    if (typeof indexOrQuery === 'number') {
      chosenIdx = indexOrQuery;
    } else {
      const asNum = Number(indexOrQuery);
      if (Number.isInteger(asNum) && String(asNum) === indexOrQuery.trim()) {
        chosenIdx = asNum;
      } else {
        chosenIdx = pages.findIndex(
          (p) =>
            p.targetInfo?.url.includes(indexOrQuery) ||
            p.targetInfo?.title.toLowerCase().includes(indexOrQuery.toLowerCase())
        );
      }
    }

    if (chosenIdx < 0 || chosenIdx >= pages.length) {
      throw new BpError('INVALID_PARAMS', `Tab "${indexOrQuery}" not found (${pages.length} tabs open)`);
    }

    const chosen = pages[chosenIdx];
    this.activePageSession = chosen;
    this.perception.resetNavigationState();
    await this.initializeTargetSession(chosen);
    if (chosen.targetInfo?.targetId) {
      await this.mux.rootSession
        .send('Target.activateTarget', { targetId: chosen.targetInfo.targetId })
        .catch(() => {});
    }

    return {
      index: chosenIdx,
      url: chosen.targetInfo?.url ?? '',
      title: chosen.targetInfo?.title ?? '',
    };
  }

  async newTab(url = 'about:blank'): Promise<{ index: number; url: string }> {
    let createdTargetId = '';
    const attachPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.mux.removeListener('targetAttached', onAttach);
        resolve();
      }, 2500);
      const onAttach = (sub: CdpSession) => {
        if (sub.targetInfo?.type === 'page' && (!createdTargetId || sub.targetInfo.targetId === createdTargetId)) {
          clearTimeout(timer);
          this.mux.removeListener('targetAttached', onAttach);
          resolve();
        }
      };
      this.mux.on('targetAttached', onAttach);
    });

    const created = await this.mux.rootSession.send<{ targetId: string }>('Target.createTarget', {
      url,
    });
    createdTargetId = created.targetId;

    // Wait for Target.attachedToTarget event (if not already present in mux)
    if (!this.mux.getPageSessions().some((p) => p.targetInfo?.targetId === createdTargetId)) {
      await attachPromise;
    }

    const pages = this.mux.getPageSessions();
    const foundIdx = pages.findIndex((p) => p.targetInfo?.targetId === createdTargetId);
    if (foundIdx >= 0) {
      await this.switchTab(foundIdx);
      return { index: foundIdx, url };
    }
    return { index: Math.max(0, pages.length - 1), url };
  }

  async closeTab(indexOrQuery?: number | string): Promise<{ closedTargetId: string; remainingTabs: number }> {
    const pages = this.mux.getPageSessions();
    if (pages.length <= 1) {
      throw new BpError('INVALID_PARAMS', 'Cannot close the last remaining browser tab; use session close instead.');
    }

    let chosenIdx = -1;
    if (indexOrQuery === undefined || indexOrQuery === '') {
      chosenIdx = pages.indexOf(this.getActivePage());
    } else if (typeof indexOrQuery === 'number') {
      chosenIdx = indexOrQuery;
    } else {
      const asNum = Number(indexOrQuery);
      if (Number.isInteger(asNum) && String(asNum) === indexOrQuery.trim()) {
        chosenIdx = asNum;
      } else {
        chosenIdx = pages.findIndex(
          (p) =>
            p.targetInfo?.url.includes(indexOrQuery) ||
            p.targetInfo?.title.toLowerCase().includes(indexOrQuery.toLowerCase())
        );
      }
    }

    if (chosenIdx < 0 || chosenIdx >= pages.length) {
      throw new BpError('INVALID_PARAMS', `Tab "${String(indexOrQuery)}" not found (${pages.length} tabs open)`);
    }

    const target = pages[chosenIdx];
    const targetId = target.targetInfo?.targetId ?? '';
    if (!targetId) {
      throw new BpError('CDP_ERROR', 'Target tab has no targetId');
    }

    await this.mux.rootSession.send('Target.closeTarget', { targetId });
    // Brief yield for Target.detachedFromTarget event
    await new Promise((r) => setTimeout(r, 60));
    const remaining = this.mux.getPageSessions();
    if (this.activePageSession === target && remaining.length > 0) {
      this.activePageSession = remaining[Math.max(0, Math.min(chosenIdx, remaining.length - 1))];
      this.perception.resetNavigationState();
    }
    return { closedTargetId: targetId, remainingTabs: remaining.length };
  }

  async manageCookies(opts: {
    action?: 'list' | 'set' | 'clear';
    domain?: string;
    name?: string;
    cookies?: any[];
  }): Promise<{ cookies?: any[]; cleared?: boolean; setCount?: number }> {
    const page = this.getActivePage();
    const action = opts.action ?? 'list';
    if (action === 'clear') {
      if (opts.name || opts.domain) {
        await page.send('Network.deleteCookies', {
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.domain ? { domain: opts.domain } : {}),
        });
      } else {
        await page.send('Network.clearBrowserCookies');
      }
      return { cleared: true };
    }
    if (action === 'set' && Array.isArray(opts.cookies)) {
      await page.send('Network.setCookies', { cookies: opts.cookies });
      return { setCount: opts.cookies.length };
    }
    const { cookies = [] } = await page.send<{ cookies: any[] }>('Network.getAllCookies');
    const filtered = opts.domain
      ? cookies.filter((c: any) => String(c.domain ?? '').includes(opts.domain!))
      : cookies;
    return { cookies: filtered };
  }

  async manageStorage(opts: {
    storageType?: 'local' | 'session';
    action?: 'get' | 'set' | 'remove' | 'clear';
    key?: string;
    value?: string;
  }): Promise<Record<string, unknown>> {
    const page = this.getActivePage();
    const targetObj = opts.storageType === 'session' ? 'sessionStorage' : 'localStorage';
    const action = opts.action ?? 'get';

    if (action === 'clear') {
      await page.send('Runtime.evaluate', { expression: `${targetObj}.clear()` });
      return { storageType: opts.storageType ?? 'local', cleared: true };
    }
    if (action === 'set' && opts.key !== undefined) {
      await page.send('Runtime.evaluate', {
        expression: `${targetObj}.setItem(${JSON.stringify(opts.key)}, ${JSON.stringify(opts.value ?? '')})`,
      });
      return { storageType: opts.storageType ?? 'local', key: opts.key, set: true };
    }
    if (action === 'remove' && opts.key !== undefined) {
      await page.send('Runtime.evaluate', {
        expression: `${targetObj}.removeItem(${JSON.stringify(opts.key)})`,
      });
      return { storageType: opts.storageType ?? 'local', key: opts.key, removed: true };
    }
    const evalRes = await page.send<{ result?: { value?: Record<string, string> } }>('Runtime.evaluate', {
      expression: `Object.fromEntries(Object.entries(${targetObj}))`,
      returnByValue: true,
    });
    return { storageType: opts.storageType ?? 'local', entries: evalRes.result?.value ?? {} };
  }

  /**
   * MCP-friendly Human-in-the-Loop handoff: waits for the user to complete manual login/2FA/CAPTCHA
   * in the live browser window until `waitForUrl` / `waitForText` / `waitForHidden` is satisfied.
   */
  async waitForHandoff(opts: {
    message?: string;
    waitForUrl?: string;
    waitForText?: string;
    waitForHidden?: string;
    timeoutMs?: number;
  }): Promise<{ completed: boolean; message: string; snapshot: SnapshotResult }> {
    const msg = opts.message ?? 'Human-in-the-loop pause: complete verification in browser.';
    if (opts.waitForUrl || opts.waitForText || opts.waitForHidden) {
      await this.act({
        op: 'wait',
        waitForUrl: opts.waitForUrl,
        waitForText: opts.waitForText,
        waitForHidden: opts.waitForHidden,
        timeoutMs: Math.min(300_000, Math.max(5000, opts.timeoutMs ?? 120_000)),
        expectEffect: false,
      });
    }
    const snapshot = await this.observe({ full: true });
    return { completed: true, message: msg, snapshot };
  }

  async saveStorageState(filePath: string): Promise<string> {
    const absPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const page = this.getActivePage();

    const { cookies = [] } = await page.send<{ cookies: any[] }>('Network.getAllCookies');
    const seenOrigins = new Set<string>();
    const origins: StorageStateFile['origins'] = [];

    // Capture localStorage & sessionStorage across ALL open tabs' distinct origins (supports multi-domain SSO!)
    const candidateTabs = [page, ...this.mux.getPageSessions().filter((p) => p !== page)];
    for (const tab of candidateTabs) {
      const storageEval = await tab
        .send<{
          result?: {
            value?: {
              origin: string;
              localStorage: Array<{ name: string; value: string }>;
              sessionStorage: Array<{ name: string; value: string }>;
            };
          };
        }>('Runtime.evaluate', {
          expression: `(() => ({
            origin: location.origin,
            localStorage: Object.entries(localStorage).map(([name, value]) => ({ name, value })),
            sessionStorage: Object.entries(sessionStorage).map(([name, value]) => ({ name, value })),
          }))()`,
          returnByValue: true,
        })
        .catch(() => null);

      const entry = storageEval?.result?.value;
      if (entry?.origin && entry.origin !== 'null' && !seenOrigins.has(entry.origin)) {
        seenOrigins.add(entry.origin);
        origins.push(entry);
      }
    }

    const state: StorageStateFile = { cookies, origins };
    fs.writeFileSync(absPath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    return absPath;
  }

  async loadStorageState(filePath: string): Promise<void> {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      throw new BpError('INVALID_PARAMS', `Storage state file not found: ${absPath}`);
    }
    const state = JSON.parse(fs.readFileSync(absPath, 'utf8')) as StorageStateFile;
    const page = this.getActivePage();

    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
      await page.send('Network.setCookies', { cookies: state.cookies });
    }

    if (Array.isArray(state.origins) && state.origins.length > 0) {
      const guardKey = `__bp_state_loaded_${Date.now()}`;
      const hydrateExpr = `(() => {
        try {
          if (sessionStorage.getItem(${JSON.stringify(guardKey)}) === '1') return;
          const entries = ${JSON.stringify(state.origins)};
          const matched = entries.find((e) => e.origin === location.origin);
          if (!matched) return;
          for (const item of matched.localStorage || []) localStorage.setItem(item.name, item.value);
          for (const item of matched.sessionStorage || []) sessionStorage.setItem(item.name, item.value);
          sessionStorage.setItem(${JSON.stringify(guardKey)}, '1');
        } catch {}
      })()`;

      // One-shot hydration per origin so subsequent reloads/logouts are NOT overwritten by stale auth state!
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: hydrateExpr });
      await page.send('Runtime.evaluate', { expression: hydrateExpr }).catch(() => {});
    }
  }

  async addMock(rule: MockRuleInput): Promise<MockRuleInfo> {
    const page = this.getActivePage();
    await this.initializeTargetSession(page);
    this.reporter.recordMockRule(rule);
    return this.mocker.addRule(page, rule);
  }

  async removeMocks(idOrAll?: string): Promise<string[]> {
    const page = this.getActivePage();
    return this.mocker.removeRules(page, idOrAll);
  }

  listMocks(): MockRuleInfo[] {
    return this.mocker.listRules();
  }

  async emulate(opts: EmulationOptions): Promise<EmulationOptions> {
    const page = this.getActivePage();
    await this.initializeTargetSession(page);

    const presets: Record<
      NonNullable<EmulationOptions['device']>,
      { width: number; height: number; deviceScaleFactor: number; mobile: boolean }
    > = {
      mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
      tablet: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true },
      desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
    };

    const vp = opts.viewport ?? (opts.device ? presets[opts.device] : undefined);
    if (vp) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        screenWidth: vp.width,
        screenHeight: vp.height,
        deviceScaleFactor: vp.deviceScaleFactor ?? 1,
        mobile: Boolean(vp.mobile),
      });
      // Reset CLS accumulator after deliberate device viewport resize so responsive reflow isn't counted as unexpected shift
      await page.send('Runtime.evaluate', { expression: 'if (window.__bp) window.__bp.clsScore = 0;' }).catch(() => {});
    }

    if (opts.colorScheme) {
      await page.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: opts.colorScheme }],
      });
    }

    if (
      opts.offline !== undefined ||
      opts.networkPreset !== undefined ||
      opts.latencyMs !== undefined ||
      opts.downloadKbps !== undefined ||
      opts.uploadKbps !== undefined
    ) {
      const presetMap = {
        'slow-3g': { offline: false, latency: 400, down: (500 * 1024) / 8, up: (500 * 1024) / 8 },
        'fast-3g': { offline: false, latency: 150, down: (1600 * 1024) / 8, up: (750 * 1024) / 8 },
        offline: { offline: true, latency: 0, down: 0, up: 0 },
        online: { offline: false, latency: 0, down: -1, up: -1 },
      };
      const preset = opts.networkPreset ? presetMap[opts.networkPreset] : undefined;
      await page.send('Network.emulateNetworkConditions', {
        offline: opts.offline ?? preset?.offline ?? false,
        latency: opts.latencyMs ?? preset?.latency ?? 0,
        downloadThroughput:
          opts.downloadKbps !== undefined ? (opts.downloadKbps * 1024) / 8 : (preset?.down ?? -1),
        uploadThroughput:
          opts.uploadKbps !== undefined ? (opts.uploadKbps * 1024) / 8 : (preset?.up ?? -1),
      });
    }

    if (opts.extraHeaders && Object.keys(opts.extraHeaders).length > 0) {
      await page.send('Network.setExtraHTTPHeaders', { headers: opts.extraHeaders }).catch(() => {});
    }

    if (opts.geolocation) {
      await page
        .send('Emulation.setGeolocationOverride', {
          latitude: opts.geolocation.latitude,
          longitude: opts.geolocation.longitude,
          accuracy: opts.geolocation.accuracy ?? 50,
        })
        .catch(() => {});
    }

    if (Array.isArray(opts.permissions) && opts.permissions.length > 0) {
      const curOrigin = page.targetInfo?.url
        ? (() => {
            try {
              return new URL(page.targetInfo!.url).origin;
            } catch {
              return undefined;
            }
          })()
        : undefined;
      await this.mux.rootSession
        .send('Browser.grantPermissions', {
          permissions: opts.permissions,
          ...(curOrigin && curOrigin !== 'null' ? { origin: curOrigin } : {}),
        })
        .catch(() => {});
    }

    if (opts.timezoneId !== undefined) {
      await page.send('Emulation.setTimezoneOverride', {
        timezoneId: opts.timezoneId,
      });
    }

    if (opts.locale !== undefined) {
      await page.send('Emulation.setLocaleOverride', {
        locale: opts.locale,
      });
    }

    if (opts.pace) {
      this.actuator.setPace(opts.pace);
    }

    this.reporter.recordEmulation(opts);
    return opts;
  }

  setDialogPolicy(policy?: DialogPolicy): DialogPolicy | { cleared: true } {
    this.telemetry.setDialogPolicy(policy);
    if (policy) {
      this.reporter.recordDialogPolicy(policy);
    }
    return policy ?? { cleared: true };
  }

  async saveBaseline(
    name: string,
    opts?: { fullPage?: boolean; visualRef?: string }
  ): Promise<{ name: string; filePath: string }> {
    const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(this.baselineDir, `${safeName}.png`);
    const pngBuf = await this.captureBaselinePngBuffer(opts);
    fs.writeFileSync(filePath, pngBuf);
    return { name: safeName, filePath };
  }

  async diffBaseline(
    name: string,
    outDiffPath?: string,
    maskRefs?: string[],
    opts?: { fullPage?: boolean; visualRef?: string; ignoreAntialiasing?: boolean }
  ): Promise<VisualDiffResult> {
    const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const baselinePath = path.join(this.baselineDir, `${safeName}.png`);
    if (!fs.existsSync(baselinePath)) {
      throw new BpError(
        'INVALID_PARAMS',
        `Visual baseline "${safeName}" does not exist yet.`,
        { suggestion: `Run "bp baseline save ${safeName}" before running diff.` }
      );
    }

    const baselineBuf = fs.readFileSync(baselinePath);
    const currentBuf = await this.captureBaselinePngBuffer(opts);

    // Resolve LIVE dynamic mask regions right before comparison (accurate even after scrolling!)
    let maskRects: Rect[] | undefined;
    if (maskRefs && maskRefs.length > 0 && !opts?.visualRef) {
      const page = this.getActivePage();
      const bpIds: number[] = [];
      const fallbackBoxes: Array<Rect | undefined> = [];
      for (const ref of maskRefs) {
        const binding = this.perception.getBinding(ref);
        if (binding) {
          bpIds.push(binding.bpId);
          fallbackBoxes.push(binding.node.box);
        }
      }
      if (bpIds.length > 0) {
        const liveEval = await page
          .send<{ result?: { value?: { rects: Array<Rect | null>; dpr: number } } }>('Runtime.evaluate', {
            expression: `({ rects: window.__bp?.getLiveRects(${JSON.stringify(bpIds)}) ?? [], dpr: window.devicePixelRatio || 1 })`,
            returnByValue: true,
          })
          .catch(() => null);
        const dpr = Number(liveEval?.result?.value?.dpr) || 1;
        const liveRects = liveEval?.result?.value?.rects ?? [];
        const resolved: Rect[] = [];
        for (let i = 0; i < bpIds.length; i++) {
          const box = liveRects[i] ?? fallbackBoxes[i];
          if (box && box.width > 0 && box.height > 0) {
            resolved.push({
              x: box.x * dpr,
              y: box.y * dpr,
              width: box.width * dpr,
              height: box.height * dpr,
            });
          }
        }
        if (resolved.length > 0) maskRects = resolved;
      }
    }

    // Pure Node.js CSP-immune YIQ + anti-aliasing-aware PNG pixel visual diff
    const raw = computeNodePngDiff(baselineBuf, currentBuf, {
      maskRects,
      ignoreAntialiasing: opts?.ignoreAntialiasing !== false,
    });

    let savedDiffPath: string | undefined;
    if (outDiffPath || raw.diffPixels > 0) {
      const targetOut = path.resolve(
        outDiffPath ?? path.join(this.baselineDir, `${safeName}.diff.png`)
      );
      fs.mkdirSync(path.dirname(targetOut), { recursive: true });
      fs.writeFileSync(targetOut, raw.diffPngBuffer);
      savedDiffPath = targetOut;
    }

    return {
      name: safeName,
      width: raw.width,
      height: raw.height,
      diffPixels: raw.diffPixels,
      totalPixels: raw.totalPixels,
      diffPercent: raw.diffPercent,
      boundingBox: raw.boundingBox,
      diffImagePath: savedDiffPath,
    };
  }

  private async captureBaselinePngBuffer(opts?: { fullPage?: boolean; visualRef?: string }): Promise<Buffer> {
    const page = this.getActivePage();
    await this.initializeTargetSession(page);
    await page.send('Runtime.evaluate', { expression: 'window.__bp?.setHudVisibility(false)' }).catch(() => {});
    try {
      let cropRect: Rect | undefined;
      let dpr = 1;
      if (opts?.visualRef) {
        const binding = this.perception.getBinding(opts.visualRef);
        if (!binding) {
          throw new BpError('REF_NOT_FOUND', `Visual target ref "${opts.visualRef}" not found.`);
        }
        // Ensure target element is scrolled inside the viewport before element-scoped visual baseline/diff capture!
        await page
          .send('Runtime.evaluate', {
            expression: `window.__bp?.scrollElementIntoSafeView(${binding.bpId})`,
            returnByValue: true,
          })
          .catch(() => null);
        const liveEval = await page
          .send<{ result?: { value?: { rect: Rect | null; dpr: number } } }>('Runtime.evaluate', {
            expression: `({ rect: window.__bp?.getLiveRects([${binding.bpId}])?.[0] ?? null, dpr: window.devicePixelRatio || 1 })`,
            returnByValue: true,
          })
          .catch(() => null);
        dpr = Number(liveEval?.result?.value?.dpr) || 1;
        cropRect = liveEval?.result?.value?.rect ?? binding.node.box;
      }

      const shot = await page.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        ...(opts?.fullPage && !opts?.visualRef ? { captureBeyondViewport: true } : {}),
      });
      const buf = Buffer.from(shot.data, 'base64');
      if (cropRect && cropRect.width >= 2 && cropRect.height >= 2) {
        return cropPngBuffer(buf, {
          x: cropRect.x * dpr,
          y: cropRect.y * dpr,
          width: cropRect.width * dpr,
          height: cropRect.height * dpr,
        });
      }
      return buf;
    } finally {
      await page.send('Runtime.evaluate', { expression: 'window.__bp?.setHudVisibility(true)' }).catch(() => {});
    }
  }

  private async waitForDownloadedFile(
    pattern: string,
    timeoutMs: number
  ): Promise<{ fileName: string; filePath: string; size: number } | null> {
    const matcher = pattern.includes('*')
      ? new RegExp(
          '^' +
            pattern
              .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
              .replace(/\*/g, '.*') +
            '$',
          'i'
        )
      : null;

    const matchesName = (name: string) =>
      matcher ? matcher.test(name) : name.toLowerCase().includes(pattern.toLowerCase());

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const d of this.telemetry.getCompletedDownloads()) {
        if (matchesName(d.suggestedFilename) && d.filePath && fs.existsSync(d.filePath)) {
          try {
            const st = fs.statSync(d.filePath);
            if (st.isFile() && st.size > 0) {
              return { fileName: d.suggestedFilename, filePath: d.filePath, size: st.size };
            }
          } catch {
            // ignore transient stat race
          }
        }
      }

      if (fs.existsSync(this.downloadDir)) {
        const files = fs.readdirSync(this.downloadDir);
        for (const f of files) {
          if (f.endsWith('.crdownload') || f.endsWith('.part') || f.endsWith('.tmp')) continue;
          if (!matchesName(f)) continue;
          const full = path.join(this.downloadDir, f);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.size > 0) {
              return { fileName: f, filePath: full, size: st.size };
            }
          } catch {
            // file still being moved/flushed
          }
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  inspectNetwork(options?: { last?: number; reqId?: string; anomaliesOnly?: boolean }): NetworkRecord[] {
    return this.telemetry.inspectRequests(options);
  }

  inspectConsole(options?: { last?: number; level?: string }): ConsoleLogEntry[] {
    return this.telemetry.inspectConsole(options);
  }

  inspectWebSockets(options?: { last?: number; urlFilter?: string }): WebSocketFrameEntry[] {
    return this.telemetry.inspectWebSockets(options);
  }

  exportHar(outPath: string): { path: string; entryCount: number } {
    return this.telemetry.exportHar(outPath);
  }

  exportReport(options: { htmlPath?: string; specPath?: string }): { htmlPath?: string; specPath?: string } {
    const out: { htmlPath?: string; specPath?: string } = {};
    if (options.htmlPath) {
      out.htmlPath = this.reporter.exportHtmlReport(options.htmlPath, `Session "${this.id}" QA Report`);
    }
    if (options.specPath) {
      out.specPath = this.reporter.exportPlaywrightSpec(options.specPath);
    }
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.cleanupFn();
  }
}
