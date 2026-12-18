export type RawInteractiveSource =
  | 'native'
  | 'aria'
  | 'react'
  | 'vue'
  | 'angular'
  | 'svelte'
  | 'listener'
  | 'cursor'
  | 'editable';

export type RawTrigger = 'click' | 'dblclick' | 'rightclick' | 'hover' | 'drag';

export interface RawProbedNode {
  bpId: number;
  tag: string;
  inputType?: string;
  domId?: string;
  testId?: string;
  framePath?: string[];
  explicitRole?: string;
  inferredRole: string;
  name: string;
  value?: string;
  placeholder?: string;
  description?: string;
  errorMessage?: string;
  interactive: boolean;
  interactiveSource?: RawInteractiveSource;
  triggers?: RawTrigger[];
  rect: { x: number; y: number; width: number; height: number };
  safePoint?: { x: number; y: number };
  inViewport: boolean;
  occluded: boolean;
  occludedByBpId?: number;
  occludedByDesc?: string;
  states: {
    disabled?: boolean;
    checked?: boolean | 'mixed';
    expanded?: boolean;
    selected?: boolean;
    required?: boolean;
    invalid?: boolean;
    readonly?: boolean;
    focused?: boolean;
    editable?: boolean;
  };
  depth: number;
  parentBpId?: number;
  isModal?: boolean;
  scrollable?: {
    scrollTop: number;
    scrollLeft: number;
    scrollHeight: number;
    scrollWidth: number;
    clientHeight: number;
    clientWidth: number;
  };
}

export type RawUiAnomalyKind =
  | 'dirty_template_text'
  | 'broken_image'
  | 'horizontal_overflow'
  | 'button_overlap'
  | 'duplicate_id'
  | 'truncated_label'
  | 'missing_alt'
  | 'unlabeled_control';

export interface RawUiAnomaly {
  kind: RawUiAnomalyKind;
  detail: string;
  bpId?: number;
}

export interface InPageScanOptions {
  includeNonInteractiveText?: boolean;
  interactiveOnly?: boolean;
  viewportOnly?: boolean;
}

export interface InPageScanPayload {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  totalDomNodes: number;
  mutationSeq: number;
  lastMutationTs: number;
  activeModalBpId?: number;
  focusedBpId?: number;
  nodes: RawProbedNode[];
  uiAnomalies: RawUiAnomaly[];
  perfMetrics: {
    cls: number;
    longTaskCount: number;
    maxLongTaskMs: number;
    lcpMs?: number;
    inpMs?: number;
    ttfbMs?: number;
  };
}

export interface SyncValueResult {
  ok: boolean;
  previousValue?: string;
  currentValue?: string;
  needsPortalSelect?: boolean;
  needsKeystrokeFallback?: boolean;
  needsRichTextPaste?: boolean;
  reason?: string;
}

export const SOM_ROOT_ID = '__bp_som_overlay_root__';
export const HUD_ROOT_ID = '__bp_live_hud_root__';

export const NATIVE_INTERACTIVE_TAGS = new Set([
  'BUTTON',
  'A',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'SUMMARY',
  'OPTION',
]);

export const ARIA_INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
]);

export const SEMANTIC_LANDMARK_ROLES = new Set([
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'heading',
  'row',
  'cell',
  'columnheader',
  'listitem',
  'navigation',
  'region',
]);

export const TRACKED_DOM_EVENTS = new Set([
  'click',
  'dblclick',
  'contextmenu',
  'mouseenter',
  'mouseover',
  'dragstart',
]);

declare global {
  interface Window {
    __bp?: any;
    __bpListenerMap?: WeakMap<EventTarget, Map<string, Set<unknown>> | Set<string>>;
    __bpShadowMap?: WeakMap<Element, ShadowRoot>;
    __bpEventHooked?: boolean;
    __bpShadowHooked?: boolean;
  }
}
