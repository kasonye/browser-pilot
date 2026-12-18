import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../daemon/client.js';
import { detectImageMimeType } from '../perception/visual-diff.js';
import { loadBpConfig } from '../protocol/config.js';
import { BpError } from '../protocol/errors.js';
import type { NetworkRecord } from '../protocol/ipc.js';
import { BP_VERSION } from '../protocol/version.js';
import { runDoctor } from './doctor.js';

/**
 * Ultra-Lean 6-Primitive MCP Server over Stdio (JSON-RPC 2.0).
 * Supports BOTH newline-delimited JSON (MCP 2024-11-05 / 2025-03-26) and Content-Length framing,
 * persistent multiplexed Daemon IPC, native multimodal image content blocks, MCP ToolAnnotations,
 * compact token-saving telemetry summaries, and notifications/cancelled support.
 */

interface McpContentBlock {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
}

const TOOLS_DEFINITION = [
  {
    name: 'bp_session',
    description:
      'Manage persistent live browser sessions: open Chrome/Edge/Firefox, attach to running browser, emulate device/network/headers/geo/theme/timezone, pre-arm JS dialog policy, save/diff viewport/element/full-page visual baselines, manage tabs/cookies/storage/auth state, run HITL handoff, or run doctor diagnostics.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'open',
            'attach',
            'emulate',
            'dialog',
            'save_baseline',
            'diff_baseline',
            'list',
            'tabs',
            'switch_tab',
            'new_tab',
            'close_tab',
            'cookies',
            'storage',
            'save_state',
            'load_state',
            'handoff',
            'doctor',
            'close',
          ],
        },
        sessionId: { type: 'string', description: 'Session identifier (auto-routes to active session if omitted)' },
        url: { type: 'string', description: 'Initial URL for open or new_tab' },
        role: { type: 'string', description: 'Persistent profile role name (e.g. "admin", "reviewer")' },
        ephemeral: {
          type: 'boolean',
          description: 'Use an isolated temp profile/download dir auto-deleted on close (zero disk clutter)',
        },
        channel: {
          type: 'string',
          enum: ['chrome', 'msedge', 'chromium', 'firefox'],
          description: 'Browser engine channel (Chromium CDP or native Firefox WebDriver BiDi)',
        },
        executablePath: { type: 'string', description: 'Optional explicit path to Chrome/Edge/Firefox binary' },
        viewport: {
          type: 'object',
          description: 'Optional custom viewport { width, height, deviceScaleFactor?, mobile? } for open or emulate',
        },
        headless: { type: 'boolean', description: 'Run headless (default false so user can watch live)' },
        ignoreHTTPSErrors: {
          type: 'boolean',
          description: 'Ignore self-signed/dev HTTPS certificate errors (default true)',
        },
        softErrorRules: {
          type: 'object',
          description: 'Optional custom HTTP 200 soft-error detection rules { enabled?, codeFields?, successCodes?, successFlagFields?, messageFields? }',
        },
        telemetryIgnorePatterns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional URL/console substrings or globs to suppress from error anomalies',
        },
        readyTimeoutMs: {
          type: 'number',
          description: 'Default actionability wait timeout (ms) for transiently disabled/occluded elements',
        },
        attachMode: { type: 'string', enum: ['chrome-auto', 'extension', 'cdp-url', 'firefox-bidi'] },
        cdpUrl: { type: 'string' },
        targetUrlFilter: { type: 'string', description: 'URL substring to pick initial active tab on attach' },
        all: { type: 'boolean', description: 'When true on close, close ALL open browser sessions' },
        tabTarget: { type: 'string', description: 'Tab index or URL substring for switch_tab / close_tab' },
        stateFile: { type: 'string', description: 'Path to auth state JSON file' },
        cookieAction: { type: 'string', enum: ['list', 'set', 'clear'] },
        cookieDomain: { type: 'string' },
        cookieName: { type: 'string' },
        cookies: { type: 'array', items: { type: 'object' } },
        storageType: { type: 'string', enum: ['local', 'session'] },
        storageAction: { type: 'string', enum: ['get', 'set', 'remove', 'clear'] },
        storageKey: { type: 'string' },
        storageValue: { type: 'string' },
        device: { type: 'string', enum: ['desktop', 'tablet', 'mobile'], description: 'Device preset for emulate' },
        colorScheme: { type: 'string', enum: ['dark', 'light', 'no-preference'], description: 'Color scheme override' },
        offline: { type: 'boolean', description: 'Toggle offline network disconnection' },
        networkPreset: { type: 'string', enum: ['slow-3g', 'fast-3g', 'offline', 'online'] },
        extraHeaders: { type: 'object', description: 'Extra HTTP request headers { key: value }' },
        geolocation: { type: 'object', description: '{ latitude, longitude, accuracy? }' },
        permissions: { type: 'array', items: { type: 'string' }, description: 'Browser permissions to grant' },
        timezoneId: { type: 'string', description: 'IANA timezone ID (e.g. "Asia/Tokyo", "America/New_York")' },
        locale: { type: 'string', description: 'BCP-47 locale override (e.g. "ja-JP", "en-US")' },
        pace: {
          type: 'string',
          enum: ['human', 'fast', 'slow'],
          description: 'Action pacing: "human" (default in headed mode), "slow" (demo pace), or "fast" (instant)',
        },
        dialogAction: { type: 'string', enum: ['accept', 'dismiss'], description: 'Policy for next alert/confirm/prompt' },
        promptText: { type: 'string', description: 'Text input for window.prompt() dialog' },
        dialogOnce: { type: 'boolean', description: 'Whether dialog policy auto-clears after 1 dialog (default true)' },
        dialogClear: { type: 'boolean', description: 'Clear active dialog policy back to default' },
        baselineName: { type: 'string', description: 'Visual baseline name for save_baseline / diff_baseline' },
        visualRef: { type: 'string', description: 'Optional element ref for component-scoped visual baseline/diff' },
        fullPage: { type: 'boolean', description: 'Capture full scrollable page for visual baseline/diff' },
        ignoreAntialiasing: { type: 'boolean', description: 'Ignore 1px font/curve anti-aliasing pixels in visual diff (default true)' },
        maskRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional element refs to mask out (e.g. dynamic timestamps/clocks) during visual diff',
        },
        diffOutPath: { type: 'string', description: 'Optional output PNG path for highlighted visual diff' },
        inlineImage: {
          type: 'boolean',
          description: 'When true on diff_baseline, return the highlighted diff PNG directly as an MCP image block',
        },
        message: { type: 'string', description: 'User-facing prompt for HITL handoff' },
        waitForUrl: { type: 'string', description: 'For handoff: wait until URL contains substring' },
        waitForText: { type: 'string', description: 'For handoff: wait until visible text appears' },
        waitForHidden: { type: 'string', description: 'For handoff: wait until text disappears' },
        timeoutMs: { type: 'number', description: 'Optional timeout (ms) for handoff wait' },
      },
      required: ['action'],
    },
  },
  {
    name: 'bp_observe',
    description:
      'Capture 4-way fused semantic page snapshot (DOMSnapshot + AXTree + C++ listeners + React/Vue/Angular/Svelte/ShadowDOM probe). Supports interactive/viewport filtering, virtual-scroll search, Set-of-Mark screenshots, and clean full-page/element screenshots.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        full: { type: 'boolean', description: 'Force full tree instead of incremental delta' },
        noFold: { type: 'boolean', description: 'Disable automatic folding of large repeating table rows/lists' },
        interactiveOnly: { type: 'boolean', description: 'Emit only interactive elements & active modals (saves tokens on text-heavy pages)' },
        viewportOnly: { type: 'boolean', description: 'Emit only elements currently inside the viewport' },
        scopeRef: { type: 'string', description: 'Subtree root ref (e.g. "e40")' },
        find: { type: 'string', description: 'Filter elements matching text/label/error' },
        scrollToFind: {
          type: 'string',
          description: 'Auto-scroll virtualized list/container in 1 turn until matching text mounts into DOM',
        },
        scrollMaxSteps: {
          type: 'number',
          description: 'Max scroll steps for scrollToFind (default 60, up to 250)',
        },
        maxNodes: {
          type: 'number',
          description: 'Optional cap on formatted snapshot items (default 250)',
        },
        somPath: { type: 'string', description: 'Optional file path to save Set-of-Mark [eN] annotated WebP/PNG screenshot' },
        screenshotPath: { type: 'string', description: 'Optional file path to save a CLEAN screenshot without SoM boxes' },
        fullPage: { type: 'boolean', description: 'Capture full scrollable page when using screenshotPath/inlineCleanImage' },
        screenshotRef: { type: 'string', description: 'Optional element ref to crop clean screenshot tightly around' },
        inlineImage: {
          type: 'boolean',
          description: 'Return the Set-of-Mark (or clean, if screenshotPath/screenshotRef/fullPage set) screenshot as a native MCP image block',
        },
      },
    },
  },
  {
    name: 'bp_act',
    description:
      'Execute a single physical browser action (supports semantic target queries, combo keys like "Control+K", Canvas (x,y) clicks, actionability readyTimeoutMs, conditional waits, and virtual scrollToFind) OR a guarded micro-batch steps[] array.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        op: {
          type: 'string',
          enum: [
            'click',
            'dblclick',
            'rightclick',
            'hover',
            'fill',
            'type',
            'press',
            'select',
            'check',
            'uncheck',
            'upload',
            'scroll',
            'drag',
            'goto',
            'reload',
            'back',
            'forward',
            'eval',
            'wait',
          ],
        },
        ref: { type: 'string', description: 'Target element ref from snapshot (e.g. "e12")' },
        target: {
          type: 'object',
          description: 'Optional semantic target query { role?, name?, tag?, placeholder?, testId?, text?, nth? } for dynamic elements',
        },
        targetRef: { type: 'string', description: 'Destination element ref for drag' },
        x: { type: 'number', description: 'Optional viewport X coordinate fallback (Canvas/SVG/PDF)' },
        y: { type: 'number', description: 'Optional viewport Y coordinate fallback (Canvas/SVG/PDF)' },
        targetX: { type: 'number', description: 'Optional destination X coordinate for coordinate drag' },
        targetY: { type: 'number', description: 'Optional destination Y coordinate for coordinate drag' },
        value: { type: 'string', description: 'Text to fill/type, option to select, key/combo (e.g. "Control+K"), URL, or JS expression' },
        files: { type: 'array', items: { type: 'string' }, description: 'File paths for upload' },
        submit: { type: 'boolean', description: 'Press Enter after fill/type' },
        deltaX: { type: 'number', description: 'For op="scroll": horizontal wheel delta in pixels' },
        deltaY: { type: 'number', description: 'For op="scroll": vertical wheel delta in pixels (negative scrolls up)' },
        scrollToFind: { type: 'string', description: 'For op="scroll": step-scroll container until text appears' },
        scrollMaxSteps: { type: 'number', description: 'Max steps for scrollToFind (default 60)' },
        waitForText: { type: 'string', description: 'For op="wait": poll locally until visible text appears' },
        waitForHidden: { type: 'string', description: 'For op="wait": poll locally until text disappears' },
        waitForUrl: { type: 'string', description: 'For op="wait": poll locally until URL includes substring' },
        waitForResponse: { type: 'string', description: 'For op="wait": poll locally until matching API response finishes' },
        readyTimeoutMs: { type: 'number', description: 'Wait up to N ms if target is transiently disabled/occluded' },
        timeoutMs: { type: 'number', description: 'Optional timeout in ms for conditional wait, portal select, or navigation' },
        expectEffect: { type: 'boolean', description: 'Set false to skip NO_EFFECT causal verification for non-mutating clicks' },
        noRetry: { type: 'boolean', description: 'Disable automatic 1x NO_EFFECT retry on non-idempotent buttons' },
        stepNote: { type: 'string', description: 'Human-readable test step description for HTML report' },
        steps: {
          type: 'array',
          description: 'Optional guarded micro-batch array of { op, ref?, target?, value, files, submit, stepNote } steps',
          items: { type: 'object' },
        },
      },
    },
  },
  {
    name: 'bp_assert',
    description:
      'Web-First assertions (with optional timeoutMs auto-wait): verify UI visibility, element value/state, URL, completed file downloads, perceptual anti-aliased visual baselines (viewport/full-page/element), Web Vitals (CLS/LCP/API latency), and zero API/Console/UI anomalies.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        visibleText: { type: 'string' },
        hiddenText: { type: 'string' },
        ref: { type: 'string' },
        expectedValue: { type: 'string' },
        expectedState: { type: 'string', enum: ['enabled', 'disabled', 'checked', 'unchecked', 'visible'] },
        urlIncludes: { type: 'string' },
        noNetworkErrors: { type: 'boolean' },
        noConsoleErrors: { type: 'boolean' },
        noUiAnomalies: { type: 'boolean', description: 'Assert zero frontend UI smells / rendering anomalies' },
        downloadedFile: { type: 'string', description: 'Verify a non-empty file matching pattern finished downloading (e.g. "*.csv")' },
        visualBaseline: { type: 'string', description: 'Compare viewport/element against saved baseline name' },
        visualRef: { type: 'string', description: 'Optional element ref for component-scoped visual diff' },
        fullPageVisual: { type: 'boolean', description: 'Compare full scrollable page against baseline' },
        ignoreAntialiasing: { type: 'boolean', description: 'Ignore 1px font anti-aliasing pixels (default true)' },
        maskRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional element refs to mask out during visualBaseline comparison',
        },
        maxDiffPercent: { type: 'number', description: 'Max allowed visual pixel diff percentage (default 0.5)' },
        diffOutPath: { type: 'string', description: 'Optional file path to save red-highlighted visual diff PNG' },
        maxApiLatencyMs: { type: 'number', description: 'Fail if slowest API call exceeded this duration in ms' },
        maxCls: { type: 'number', description: 'Fail if Cumulative Layout Shift (CLS) exceeded threshold (e.g. 0.1)' },
        maxLcpMs: { type: 'number', description: 'Fail if Largest Contentful Paint (LCP) exceeded threshold in ms' },
        timeoutMs: { type: 'number', description: 'Auto-retry assertions until passing or timeoutMs expires (web-first polling)' },
        note: { type: 'string' },
      },
    },
  },
  {
    name: 'bp_telemetry',
    description:
      'Inspect compact HTTP/Soft-API/GraphQL summaries (pass reqId to drill into full redacted headers/bodies), inspect Console logs or WebSocket frames, export HAR 1.2, clear telemetry, OR inject/patch/clear scoped live network mocks & fault chaos rules.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        reqId: { type: 'string', description: 'Specific request ID to inspect full redacted request/response headers & body' },
        last: { type: 'number', description: 'Number of recent entries to list (default 20)' },
        anomaliesOnly: { type: 'boolean', description: 'Only return failed or soft-error API calls' },
        consoleLogs: { type: 'boolean', description: 'Inspect captured browser console logs (log/info/warn/error/uncaught)' },
        consoleLevel: { type: 'string', description: 'Optional console level filter (log|info|warn|error|debug|uncaught|dialog)' },
        wsFrames: { type: 'boolean', description: 'Inspect recent WebSocket sent/received frame previews' },
        wsFilter: { type: 'string', description: 'Optional WebSocket URL substring filter' },
        exportHarPath: { type: 'string', description: 'Export captured redacted network traffic to a HAR 1.2 file' },
        clear: { type: 'boolean' },
        mock: {
          type: 'object',
          description:
            'Add a live network mock/patch/fault rule: { urlPattern, method?, stage?: "Request"|"Response", status?, body?, patchJson?, contentType?, delayMs?, abortError?, times? }',
        },
        unmock: {
          type: 'string',
          description: 'Remove mock rule by id, urlPattern, or "all"',
        },
        listMocks: {
          type: 'boolean',
          description: 'List active network mock rules and hit counts',
        },
      },
    },
  },
  {
    name: 'bp_report',
    description:
      'Export the recorded interactive QA trajectory as a standalone filterable HTML verification report (with automatic password redaction) and/or runnable Playwright .spec.ts regression test (with frameLocator, dynamic-ID filtering, dialog & route mocks).',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        htmlPath: { type: 'string', description: 'Output HTML report file path' },
        specPath: { type: 'string', description: 'Optional Playwright .spec.ts output path' },
      },
    },
  },
];

const client = new DaemonClient(undefined, { persistent: true });
let useContentLengthFraming = false;
const cancelledRequestIds = new Set<string | number>();

export function formatCompactNetworkSummary(records: NetworkRecord[]): string {
  if (records.length === 0) {
    return '[Network] 0 requests captured.';
  }
  const lines = [`[Network] ${records.length} request(s) (pass reqId to drill into full headers/body):`];
  for (const r of records) {
    lines.push(
      `  [${r.reqId}] ${r.method} ${r.url} -> ${r.status ?? r.failedText ?? 'PENDING'} (${r.durationMs ?? 0}ms, ${r.resourceType})${
        r.anomaly ? `  ! ${r.anomaly.kind.toUpperCase()}: ${r.anomaly.summary}` : ''
      }`
    );
  }
  return lines.join('\n');
}

function sendJsonRpc(msg: Record<string, unknown>): void {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

function readImageAsMcpBlock(filePath: string): McpContentBlock | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    const mimeType = detectImageMimeType(buf, path.extname(filePath));
    const data = buf.toString('base64');
    return { type: 'image', data, mimeType };
  } catch {
    return null;
  }
}

async function handleToolCall(
  name: string,
  args: Record<string, any> = {}
): Promise<{ content: McpContentBlock[]; isError?: boolean }> {
  const explicitSid: string | undefined = args.sessionId;
  const { config: bpConfig } = loadBpConfig();
  const textResult = (text: string, isError?: boolean, extraBlocks: McpContentBlock[] = []) => ({
    content: [{ type: 'text' as const, text }, ...extraBlocks],
    ...(isError ? { isError: true } : {}),
  });

  switch (name) {
    case 'bp_session': {
      switch (args.action) {
        case 'doctor': {
          const report = await runDoctor();
          return textResult(report.formatted);
        }
        case 'open': {
          const openSid = explicitSid ?? 'default';
          const r = await client.call(
            'session.open',
            {
              sessionId: openSid,
              url: args.url,
              role: args.role ?? bpConfig.defaultRole,
              ephemeral: args.ephemeral,
              baselineDir: bpConfig.baselineDir,
              headless: args.headless !== undefined ? args.headless : bpConfig.headless,
              ignoreHTTPSErrors: args.ignoreHTTPSErrors !== undefined ? args.ignoreHTTPSErrors : bpConfig.ignoreHTTPSErrors,
              pace: args.pace ?? bpConfig.pace,
              browserChannel: args.channel ?? bpConfig.defaultChannel,
              executablePath: args.executablePath,
              viewport: args.viewport ?? bpConfig.viewport,
              softErrorRules: args.softErrorRules ?? bpConfig.softErrorRules,
              telemetryIgnorePatterns: args.telemetryIgnorePatterns ?? bpConfig.telemetryIgnorePatterns,
              readyTimeoutMs: args.readyTimeoutMs ?? bpConfig.readyTimeoutMs,
            },
            openSid
          );
          return textResult(`[Session "${r.sessionId}"] ${r.reused ? 'Reused' : 'Opened'}\n${r.snapshot.formatted}`);
        }
        case 'attach': {
          const targetSid = explicitSid ?? 'default';
          const r = await client.call(
            'session.attach',
            {
              sessionId: targetSid,
              mode: args.attachMode ?? 'chrome-auto',
              cdpUrl: args.cdpUrl,
              targetUrlFilter: args.targetUrlFilter,
              pace: args.pace ?? bpConfig.pace,
              softErrorRules: args.softErrorRules ?? bpConfig.softErrorRules,
              telemetryIgnorePatterns: args.telemetryIgnorePatterns ?? bpConfig.telemetryIgnorePatterns,
              readyTimeoutMs: args.readyTimeoutMs ?? bpConfig.readyTimeoutMs,
            },
            targetSid
          );
          return textResult(`[Attached "${r.sessionId}"]\n${r.snapshot.formatted}`);
        }
        case 'list': {
          const list = await client.call('session.list', {}, explicitSid);
          return textResult(JSON.stringify(list, null, 2));
        }
        case 'tabs': {
          const tabs = await client.call('session.tabs', {}, explicitSid);
          return textResult(JSON.stringify(tabs, null, 2));
        }
        case 'switch_tab': {
          const res = await client.call('session.switchTab', { target: args.tabTarget ?? 0 }, explicitSid);
          return textResult(`Switched to tab [${res.index}] "${res.title}" (${res.url})`);
        }
        case 'new_tab': {
          const res = await client.call('session.newTab', { url: args.url ?? 'about:blank' }, explicitSid);
          return textResult(`Opened tab [${res.index}] ${res.url}`);
        }
        case 'close_tab': {
          const res = await client.call('session.closeTab', { target: args.tabTarget }, explicitSid);
          return textResult(`Closed tab ${res.closedTargetId} (remaining=${res.remainingTabs})`);
        }
        case 'cookies': {
          const res = await client.call(
            'session.cookies',
            {
              action: args.cookieAction ?? 'list',
              domain: args.cookieDomain,
              name: args.cookieName,
              cookies: args.cookies,
            },
            explicitSid
          );
          return textResult(JSON.stringify(res, null, 2));
        }
        case 'storage': {
          const res = await client.call(
            'session.storage',
            {
              storageType: args.storageType ?? 'local',
              action: args.storageAction ?? 'get',
              key: args.storageKey,
              value: args.storageValue,
            },
            explicitSid
          );
          return textResult(JSON.stringify(res, null, 2));
        }
        case 'save_state': {
          const res = await client.call('session.saveState', { filePath: args.stateFile ?? 'auth-state.json' }, explicitSid);
          return textResult(`Saved auth state to ${res.path}`);
        }
        case 'load_state': {
          await client.call('session.loadState', { filePath: args.stateFile ?? 'auth-state.json' }, explicitSid);
          return textResult(`Loaded auth state from ${args.stateFile ?? 'auth-state.json'}`);
        }
        case 'handoff': {
          const res = await client.call(
            'session.handoff',
            {
              message: args.message,
              waitForUrl: args.waitForUrl,
              waitForText: args.waitForText,
              waitForHidden: args.waitForHidden,
              timeoutMs: args.timeoutMs,
            },
            explicitSid,
            Math.max(45_000, (args.timeoutMs ?? 120_000) + 5000)
          );
          return textResult(`[Handoff] ${res.message}\n${res.snapshot.formatted}`);
        }
        case 'emulate': {
          const applied = await client.call(
            'session.emulate',
            {
              device: args.device,
              viewport: args.viewport,
              colorScheme: args.colorScheme,
              offline: args.offline,
              networkPreset: args.networkPreset,
              extraHeaders: args.extraHeaders,
              geolocation: args.geolocation,
              permissions: args.permissions,
              timezoneId: args.timezoneId,
              locale: args.locale,
              pace: args.pace,
            },
            explicitSid
          );
          return textResult(`Applied environment emulation: ${JSON.stringify(applied)}`);
        }
        case 'dialog': {
          const pol = await client.call(
            'session.dialog',
            {
              clear: args.dialogClear,
              action: args.dialogAction ?? 'accept',
              promptText: args.promptText,
              once: args.dialogOnce !== undefined ? args.dialogOnce : true,
            },
            explicitSid
          );
          return textResult(`Pre-armed dialog policy: ${JSON.stringify(pol)}`);
        }
        case 'save_baseline': {
          const saved = await client.call(
            'visual.saveBaseline',
            { name: args.baselineName ?? 'default', fullPage: args.fullPage, visualRef: args.visualRef },
            explicitSid
          );
          return textResult(`Saved visual baseline "${saved.name}" to ${saved.filePath}`);
        }
        case 'diff_baseline': {
          const diff = await client.call(
            'visual.diffBaseline',
            {
              name: args.baselineName ?? 'default',
              outPath: args.diffOutPath,
              maskRefs: args.maskRefs,
              fullPage: args.fullPage,
              visualRef: args.visualRef,
              ignoreAntialiasing: args.ignoreAntialiasing,
            },
            explicitSid
          );
          const extra: McpContentBlock[] = [];
          if (args.inlineImage && diff.diffImagePath) {
            const img = readImageAsMcpBlock(diff.diffImagePath);
            if (img) extra.push(img);
          }
          return textResult(JSON.stringify(diff, null, 2), false, extra);
        }
        case 'close': {
          const res = await client.call('session.close', { all: Boolean(args.all) }, explicitSid);
          return textResult(`Closed session(s): ${res.closed.join(', ')}`);
        }
        default:
          throw new BpError('INVALID_PARAMS', `Unsupported bp_session action: ${String(args.action)}`);
      }
    }

    case 'bp_observe': {
      const wantsCleanShot = Boolean(args.screenshotPath || args.fullPage || args.screenshotRef);
      const effectiveScreenshotPath =
        args.screenshotPath ??
        (args.inlineImage && wantsCleanShot
          ? path.join(os.tmpdir(), `bp-shot-${explicitSid ?? 'auto'}-${Date.now()}.png`)
          : undefined);
      const effectiveSomPath =
        args.somPath ??
        (args.inlineImage && !wantsCleanShot
          ? path.join(os.tmpdir(), `bp-som-${explicitSid ?? 'auto'}-${Date.now()}.webp`)
          : undefined);
      const r = await client.call(
        'observe',
        {
          full: args.full,
          noFold: args.noFold,
          interactiveOnly: args.interactiveOnly,
          viewportOnly: args.viewportOnly,
          scopeRef: args.scopeRef,
          find: args.find,
          scrollToFind: args.scrollToFind,
          scrollMaxSteps: args.scrollMaxSteps,
          maxNodes: args.maxNodes,
          somPath: effectiveSomPath,
          screenshotPath: effectiveScreenshotPath,
          fullPage: args.fullPage,
          screenshotRef: args.screenshotRef,
        },
        explicitSid
      );
      const extra: McpContentBlock[] = [];
      const inlineFile = r.screenshotPath ?? r.somImagePath;
      const isTempFile = (!args.screenshotPath && Boolean(effectiveScreenshotPath)) || (!args.somPath && Boolean(effectiveSomPath));
      if (args.inlineImage && inlineFile) {
        const img = readImageAsMcpBlock(inlineFile);
        if (img) extra.push(img);
        if (isTempFile) {
          try {
            fs.unlinkSync(inlineFile);
          } catch {
            // ignore temp cleanup error
          }
        }
      }
      return textResult(r.formatted, false, extra);
    }

    case 'bp_act': {
      if (Array.isArray(args.steps) && args.steps.length > 0) {
        const b = await client.call('batch', { steps: args.steps }, explicitSid);
        return textResult(b.formatted, !b.ok);
      }
      const r = await client.call(
        'act',
        {
          command: {
            op: args.op,
            ref: args.ref,
            target: args.target,
            targetRef: args.targetRef,
            x: args.x,
            y: args.y,
            targetX: args.targetX,
            targetY: args.targetY,
            value: args.value,
            files: args.files,
            submit: args.submit,
            deltaX: args.deltaX,
            deltaY: args.deltaY,
            scrollToFind: args.scrollToFind,
            scrollMaxSteps: args.scrollMaxSteps,
            waitForText: args.waitForText,
            waitForHidden: args.waitForHidden,
            waitForUrl: args.waitForUrl,
            waitForResponse: args.waitForResponse,
            readyTimeoutMs: args.readyTimeoutMs,
            timeoutMs: args.timeoutMs,
            expectEffect: args.expectEffect,
            noRetry: args.noRetry,
            stepNote: args.stepNote,
          },
        },
        explicitSid
      );
      return textResult(r.formatted, !r.ok);
    }

    case 'bp_assert': {
      const r = await client.call('assert', args, explicitSid);
      return textResult(r.formatted, !r.passed);
    }

    case 'bp_telemetry': {
      if (args.exportHarPath) {
        const har = await client.call('telemetry.exportHar', { outPath: args.exportHarPath }, explicitSid);
        return textResult(`Exported HAR (${har.entryCount} entries) -> ${har.path}`);
      }
      if (args.mock && typeof args.mock === 'object') {
        const added = await client.call('network.mock', args.mock, explicitSid);
        return textResult(JSON.stringify(added, null, 2));
      }
      if (args.unmock !== undefined) {
        const rem = await client.call('network.unmock', { idOrAll: String(args.unmock) }, explicitSid);
        return textResult(JSON.stringify(rem, null, 2));
      }
      if (args.listMocks) {
        const rules = await client.call('network.mocks', {}, explicitSid);
        return textResult(JSON.stringify(rules, null, 2));
      }
      if (args.consoleLogs) {
        const logs = await client.call(
          'telemetry.console',
          { last: args.last ?? 50, level: args.consoleLevel },
          explicitSid
        );
        return textResult(JSON.stringify(logs, null, 2));
      }
      if (args.wsFrames) {
        const frames = await client.call(
          'telemetry.ws',
          { last: args.last ?? 50, urlFilter: args.wsFilter },
          explicitSid
        );
        return textResult(JSON.stringify(frames, null, 2));
      }
      if (args.clear) {
        await client.call('telemetry.clear', {}, explicitSid);
        return textResult('Telemetry cleared.');
      }
      const list = await client.call<NetworkRecord[]>(
        'telemetry.inspect',
        { reqId: args.reqId, last: args.last ?? 20, anomaliesOnly: args.anomaliesOnly },
        explicitSid
      );
      // Token-efficient summary by default; full redacted headers & body only when reqId is specified!
      if (args.reqId) {
        return textResult(JSON.stringify(list, null, 2));
      }
      return textResult(formatCompactNetworkSummary(list));
    }

    case 'bp_report': {
      const r = await client.call(
        'report.export',
        { htmlPath: args.htmlPath ?? './reports/bp-report.html', specPath: args.specPath },
        explicitSid
      );
      return textResult(JSON.stringify(r, null, 2));
    }

    default:
      throw new BpError('INVALID_PARAMS', `Unknown MCP tool: ${name}`);
  }
}

async function handleJsonRpcMessage(msg: any): Promise<void> {
  if (!msg || typeof msg !== 'object') return;

  // Handle MCP notifications (no id)
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === 'notifications/cancelled' && msg.params?.requestId !== undefined) {
      cancelledRequestIds.add(msg.params.requestId);
    }
    return;
  }

  try {
    switch (msg.method) {
      case 'initialize': {
        const clientProto = msg.params?.protocolVersion ?? '2025-03-26';
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: { name: 'browser-pilot', version: BP_VERSION },
          },
        });
        return;
      }

      case 'ping': {
        sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }

      case 'tools/list': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: TOOLS_DEFINITION },
        });
        return;
      }

      case 'tools/call': {
        const toolName: string = msg.params?.name;
        const toolArgs: Record<string, any> = msg.params?.arguments ?? {};
        try {
          const out = await handleToolCall(toolName, toolArgs);
          if (cancelledRequestIds.delete(msg.id)) return;
          sendJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: out.content,
              ...(out.isError ? { isError: true } : {}),
            },
          });
        } catch (toolErr) {
          if (cancelledRequestIds.delete(msg.id)) return;
          const errText =
            toolErr instanceof BpError
              ? `[${toolErr.code}] ${toolErr.message}${toolErr.suggestion ? `\nHint: ${toolErr.suggestion}` : ''}`
              : toolErr instanceof Error
                ? toolErr.message
                : String(toolErr);
          sendJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: errText }],
              isError: true,
            },
          });
        }
        return;
      }

      default: {
        sendJsonRpc({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
        });
      }
    }
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

let rawBuf = Buffer.alloc(0);

const isMcpEntryPoint = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(argv1);
    return (
      selfPath === entryPath ||
      path.basename(entryPath).toLowerCase() === 'mcp.js' ||
      path.basename(entryPath).toLowerCase() === 'bp-mcp' ||
      path.basename(entryPath).toLowerCase() === 'bp-mcp.cmd'
    );
  } catch {
    return true;
  }
})();

if (isMcpEntryPoint) {
  process.stdin.on('data', (chunk: Buffer) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);

    while (rawBuf.length > 0) {
      let lead = 0;
      while (
        lead < rawBuf.length &&
        (rawBuf[lead] === 0x0d || rawBuf[lead] === 0x0a || rawBuf[lead] === 0x20 || rawBuf[lead] === 0x09)
      ) {
        lead++;
      }
      if (lead > 0) {
        rawBuf = rawBuf.subarray(lead);
        if (rawBuf.length === 0) break;
      }

      const firstByte = rawBuf[0];
      if (firstByte !== 0x7b && firstByte !== 0x5b) {
        const sepIdx = rawBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) {
          const preview = rawBuf.subarray(0, Math.min(rawBuf.length, 64)).toString('utf8');
          if (!/^(?:Content-Length|Content-Type):/i.test(preview)) {
            const nlIdx = rawBuf.indexOf(0x0a);
            if (nlIdx === -1) break;
            rawBuf = rawBuf.subarray(nlIdx + 1);
            continue;
          }
          break;
        }
        const headerStr = rawBuf.subarray(0, sepIdx).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          rawBuf = rawBuf.subarray(sepIdx + 4);
          continue;
        }
        useContentLengthFraming = true;
        const len = Number(match[1]);
        const bodyStart = sepIdx + 4;
        if (rawBuf.length < bodyStart + len) break;
        const bodyStr = rawBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
        rawBuf = rawBuf.subarray(bodyStart + len);
        try {
          void handleJsonRpcMessage(JSON.parse(bodyStr));
        } catch {
          // ignore malformed frame
        }
      } else {
        const nlIdx = rawBuf.indexOf(0x0a);
        if (nlIdx === -1) break;
        const line = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          void handleJsonRpcMessage(JSON.parse(line));
        } catch {
          // ignore malformed line
        }
      }
    }
  });
}
