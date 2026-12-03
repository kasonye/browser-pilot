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

export interface ActionCommand {
  op: ActionOp;
  ref?: string;
  targetRef?: string;
  value?: string;
  files?: string[];
  submit?: boolean;
  deltaX?: number;
  deltaY?: number;
  expectEffect?: boolean;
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

export interface ActionReceipt {
  ok: boolean;
  status: 'OK' | 'NO_EFFECT' | 'SOFT_ERROR_DETECTED' | 'HTTP_ERROR_DETECTED' | 'CONSOLE_ERROR_DETECTED' | 'ERROR';
  action: ActionCommand;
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
  note?: string;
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
  headless?: boolean;
  browserChannel?: 'chrome' | 'msedge' | 'chromium' | 'firefox';
  executablePath?: string;
  viewport?: { width: number; height: number };
  softErrorRules?: SoftErrorRuleConfig;
}

export interface SessionAttachParams {
  sessionId?: string;
  mode: 'chrome-auto' | 'cdp-url' | 'extension' | 'firefox-bidi';
  cdpUrl?: string;
  targetUrlFilter?: string;
  softErrorRules?: SoftErrorRuleConfig;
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
  | 'session.saveState'
  | 'session.loadState'
  | 'observe'
  | 'act'
  | 'batch'
  | 'assert'
  | 'telemetry.inspect'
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
  result?: T;
  error?: {
    code: string;
    message: string;
    suggestion?: string;
    details?: Record<string, unknown>;
  };
}
