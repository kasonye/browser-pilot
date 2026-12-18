import type { SnapshotOptions, SnapshotResult } from './snapshot.js';

export type ActionOp =
  | 'click'
  | 'dblclick'
  | 'rightclick'
  | 'hover'
  | 'fill'
  | 'type'
  | 'press'
  | 'select'
  | 'check'
  | 'uncheck'
  | 'upload'
  | 'scroll'
  | 'drag'
  | 'goto'
  | 'reload'
  | 'back'
  | 'forward'
  | 'eval'
  | 'wait';

export interface ActionTargetQuery {
  role?: string;
  name?: string;
  tag?: string;
  placeholder?: string;
  testId?: string;
  text?: string;
  nth?: number;
}

export interface ActionCommand {
  op: ActionOp;
  ref?: string;
  target?: ActionTargetQuery;
  targetRef?: string;
  x?: number;
  y?: number;
  targetX?: number;
  targetY?: number;
  value?: string;
  files?: string[];
  submit?: boolean;
  deltaX?: number;
  deltaY?: number;
  scrollToFind?: string;
  scrollMaxSteps?: number;
  waitForText?: string;
  waitForHidden?: string;
  waitForUrl?: string;
  waitForResponse?: string;
  readyTimeoutMs?: number;
  expectEffect?: boolean;
  noRetry?: boolean;
  stepNote?: string;
  timeoutMs?: number;
}

export interface NetworkAnomaly {
  reqId: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  kind: 'http_error' | 'network_fail' | 'soft_api_error';
  summary: string;
  requestBodyPreview?: string;
  responseBodyPreview?: string;
}

export interface NetworkRecord {
  reqId: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  mimeType?: string;
  startTime: number;
  endTime?: number;
  durationMs?: number;
  failedText?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  isStreaming?: boolean;
  anomaly?: NetworkAnomaly;
}

export interface ConsoleAnomaly {
  timestamp: number;
  level: 'error' | 'uncaught' | 'warning' | 'dialog';
  text: string;
  url?: string;
  stack?: string;
}

export interface ConsoleLogEntry {
  seq: number;
  timestamp: number;
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'assert' | 'uncaught' | 'dialog';
  text: string;
  url?: string;
  lineNumber?: number;
}

export interface WebSocketFrameEntry {
  seq: number;
  timestamp: number;
  requestId: string;
  url: string;
  direction: 'sent' | 'received';
  payloadPreview: string;
}

export interface TelemetryDelta {
  totalRequests: number;
  causalRequests: number;
  completedUrls: string[];
  networkAnomalies: NetworkAnomaly[];
  consoleAnomalies: ConsoleAnomaly[];
  downloads: Array<{ guid: string; suggestedFilename: string; state: string; filePath?: string }>;
}

export type CausalSignal =
  | 'dom_mutated'
  | 'value_changed'
  | 'url_changed'
  | 'focus_changed'
  | 'network_triggered'
  | 'dialog_handled'
  | 'download_started'
  | 'scroll_changed'
  | 'eval_completed'
  | 'wait_completed';

export interface CausalVerification {
  verified: boolean;
  retried: boolean;
  signals: CausalSignal[];
  settleDurationMs: number;
  diagnostic?: string;
}

export interface ResolvedTargetMeta {
  ref: string;
  tag: string;
  inputType?: string;
  role: string;
  name: string;
  domId?: string;
  testId?: string;
  placeholder?: string;
  interactiveSource?: string;
  ordinal?: number;
  framePath?: string[];
}

export interface ActionReceipt {
  ok: boolean;
  status: 'OK' | 'NO_EFFECT' | 'SOFT_ERROR_DETECTED' | 'HTTP_ERROR_DETECTED' | 'CONSOLE_ERROR_DETECTED' | 'ERROR';
  action: ActionCommand;
  resolvedTarget?: ResolvedTargetMeta;
  resolvedDestTarget?: ResolvedTargetMeta;
  durationMs: number;
  evalResult?: unknown;
  causal: CausalVerification;
  telemetry: TelemetryDelta;
  snapshot: SnapshotResult;
  formatted: string;
}

export interface BatchReceipt {
  ok: boolean;
  completedSteps: number;
  totalSteps: number;
  durationMs: number;
  circuitBrokenAt?: {
    stepIndex: number;
    reason: string;
  };
  stepReceipts: ActionReceipt[];
  finalSnapshot: SnapshotResult;
  formatted: string;
}

export interface AssertOptions {
  visibleText?: string;
  hiddenText?: string;
  ref?: string;
  expectedValue?: string;
  expectedState?: 'enabled' | 'disabled' | 'checked' | 'unchecked' | 'visible';
  urlIncludes?: string;
  noNetworkErrors?: boolean;
  noConsoleErrors?: boolean;
  noUiAnomalies?: boolean;
  downloadedFile?: string;
  visualBaseline?: string;
  visualRef?: string;
  fullPageVisual?: boolean;
  ignoreAntialiasing?: boolean;
  maskRefs?: string[];
  maxDiffPercent?: number;
  diffOutPath?: string;
  maxApiLatencyMs?: number;
  maxCls?: number;
  maxLcpMs?: number;
  timeoutMs?: number;
  note?: string;
}

export interface DialogPolicy {
  action: 'accept' | 'dismiss';
  promptText?: string;
  once?: boolean;
}

export interface VisualDiffResult {
  name: string;
  width: number;
  height: number;
  diffPixels: number;
  totalPixels: number;
  diffPercent: number;
  boundingBox?: { x: number; y: number; width: number; height: number };
  diffImagePath?: string;
}

export interface MockRuleInput {
  urlPattern: string;
  method?: string;
  stage?: 'Request' | 'Response';
  status?: number;
  body?: string;
  patchJson?: Record<string, unknown>;
  contentType?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  abortError?: boolean;
  times?: number;
}

export interface MockRuleInfo extends MockRuleInput {
  id: string;
  hitCount: number;
}

export type ActionPace = 'human' | 'fast' | 'slow';

export type NetworkPreset = 'slow-3g' | 'fast-3g' | 'offline' | 'online';

export interface EmulationOptions {
  device?: 'desktop' | 'tablet' | 'mobile';
  viewport?: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean };
  colorScheme?: 'dark' | 'light' | 'no-preference';
  offline?: boolean;
  networkPreset?: NetworkPreset;
  latencyMs?: number;
  downloadKbps?: number;
  uploadKbps?: number;
  extraHeaders?: Record<string, string>;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  permissions?: string[];
  timezoneId?: string;
  locale?: string;
  pace?: ActionPace;
}

export interface AssertResult {
  passed: boolean;
  checks: Array<{ name: string; passed: boolean; detail: string }>;
  formatted: string;
}

export interface SessionOpenParams {
  sessionId?: string;
  url?: string;
  role?: string;
  ephemeral?: boolean;
  baselineDir?: string;
  headless?: boolean;
  pace?: ActionPace;
  browserChannel?: 'chrome' | 'msedge' | 'chromium' | 'firefox';
  executablePath?: string;
  viewport?: { width: number; height: number };
  ignoreHTTPSErrors?: boolean;
  softErrorRules?: SoftErrorRuleConfig;
  telemetryIgnorePatterns?: string[];
  readyTimeoutMs?: number;
}

export interface SessionAttachParams {
  sessionId?: string;
  mode: 'chrome-auto' | 'cdp-url' | 'extension' | 'firefox-bidi';
  cdpUrl?: string;
  targetUrlFilter?: string;
  pace?: ActionPace;
  softErrorRules?: SoftErrorRuleConfig;
  telemetryIgnorePatterns?: string[];
  readyTimeoutMs?: number;
}

export interface SoftErrorRuleConfig {
  enabled?: boolean;
  codeFields?: string[];
  successCodes?: Array<string | number>;
  successFlagFields?: string[];
  messageFields?: string[];
}

export type DaemonMethod =
  | 'ping'
  | 'shutdown'
  | 'session.open'
  | 'session.attach'
  | 'session.list'
  | 'session.close'
  | 'session.tabs'
  | 'session.switchTab'
  | 'session.newTab'
  | 'session.closeTab'
  | 'session.saveState'
  | 'session.loadState'
  | 'session.cookies'
  | 'session.storage'
  | 'session.handoff'
  | 'session.emulate'
  | 'session.dialog'
  | 'visual.saveBaseline'
  | 'visual.diffBaseline'
  | 'observe'
  | 'act'
  | 'batch'
  | 'assert'
  | 'network.mock'
  | 'network.unmock'
  | 'network.mocks'
  | 'telemetry.inspect'
  | 'telemetry.console'
  | 'telemetry.ws'
  | 'telemetry.exportHar'
  | 'telemetry.clear'
  | 'report.export';

export interface DaemonRequest {
  id: string;
  method: DaemonMethod;
  sessionId?: string;
  params?: Record<string, unknown>;
}

export interface DaemonResponse<T = unknown> {
  id: string;
  ok: boolean;
  version?: string;
  result?: T;
  error?: {
    code: string;
    message: string;
    suggestion?: string;
    details?: Record<string, unknown>;
  };
}
