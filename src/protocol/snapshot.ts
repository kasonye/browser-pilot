export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export type InteractiveSource =
  | 'native'
  | 'aria'
  | 'react'
  | 'vue'
  | 'angular'
  | 'svelte'
  | 'listener'
  | 'cursor'
  | 'editable';

export type ActionTrigger = 'click' | 'dblclick' | 'rightclick' | 'hover' | 'drag';

export interface NodeStates {
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  required?: boolean;
  invalid?: boolean;
  readonly?: boolean;
  focused?: boolean;
  editable?: boolean;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
}

export interface SemanticNode {
  ref: string;
  frameId: string;
  framePath?: string[];
  cdpSessionId?: string;
  backendNodeId: number;
  tag: string;
  inputType?: string;
  domId?: string;
  testId?: string;
  ordinal?: number;
  role: string;
  name: string;
  value?: string;
  placeholder?: string;
  description?: string;
  errorMessage?: string;
  interactive: boolean;
  interactiveSource?: InteractiveSource;
  triggers?: ActionTrigger[];
  box: Rect;
  safePoint?: Point;
  inViewport: boolean;
  paintOrder: number;
  occluded: boolean;
  occludedBy?: string;
  states: NodeStates;
  depth: number;
  parentRef?: string;
  scrollable?: ScrollMetrics;
  signature: string;
}

export interface NodeChange {
  node: SemanticNode;
  changes: string[];
}

export interface SnapshotDelta {
  added: SemanticNode[];
  changed: NodeChange[];
  removedRefs: string[];
  unchangedCount: number;
}

export interface SnapshotOptions {
  full?: boolean;
  scopeRef?: string;
  find?: string;
  scrollToFind?: string;
  scrollMaxSteps?: number;
  somPath?: string;
  screenshotPath?: string;
  fullPage?: boolean;
  screenshotRef?: string;
  inlineImage?: boolean;
  includeNonInteractiveText?: boolean;
  interactiveOnly?: boolean;
  viewportOnly?: boolean;
  maxNodes?: number;
  noFold?: boolean;
  lightweight?: boolean;
}

export type UiAnomalyKind =
  | 'dirty_template_text'
  | 'broken_image'
  | 'horizontal_overflow'
  | 'button_overlap'
  | 'duplicate_id'
  | 'truncated_label'
  | 'missing_alt'
  | 'unlabeled_control';

export interface UiAnomaly {
  kind: UiAnomalyKind;
  detail: string;
  bpId?: number;
  ref?: string;
}

export interface PerfMetrics {
  cls: number;
  longTaskCount: number;
  maxLongTaskMs: number;
  lcpMs?: number;
  inpMs?: number;
  ttfbMs?: number;
}

export interface SnapshotResult {
  mode: 'full' | 'delta';
  url: string;
  title: string;
  viewport: { width: number; height: number };
  timestamp: number;
  scanDurationMs: number;
  totalDomNodes: number;
  visibleInteractiveCount: number;
  occludedCount: number;
  activeModalRef?: string;
  focusedRef?: string;
  nodes: SemanticNode[];
  uiAnomalies?: UiAnomaly[];
  perfMetrics?: PerfMetrics;
  delta?: SnapshotDelta;
  somImagePath?: string;
  screenshotPath?: string;
  formatted: string;
}
