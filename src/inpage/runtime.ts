/**
 * Browser-Pilot In-Page Micro-Kernel (__bp)
 * Pre-injected into every frame via Page.addScriptToEvaluateOnNewDocument.
 * Zero external dependencies. Runs natively in Blink/V8.
 */

export interface RawProbedNode {
  bpId: number;
  tag: string;
  inputType?: string;
  domId?: string;
  testId?: string;
  explicitRole?: string;
  inferredRole: string;
  name: string;
  value?: string;
  placeholder?: string;
  description?: string;
  interactive: boolean;
  interactiveSource?: 'native' | 'aria' | 'react' | 'vue' | 'listener' | 'cursor' | 'editable';
  triggers?: Array<'click' | 'dblclick' | 'rightclick' | 'hover' | 'drag'>;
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

export interface RawUiAnomaly {
  kind: 'dirty_template_text' | 'broken_image' | 'horizontal_overflow' | 'button_overlap';
  detail: string;
  bpId?: number;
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
  };
}

declare global {
  interface Window {
    __bp?: BrowserPilotInPageRuntime;
  }
}

import { BP_VERSION } from '../protocol/version.js';

const SOM_ROOT_ID = '__bp_som_overlay_root__';
const HUD_ROOT_ID = '__bp_live_hud_root__';
const BP_RUNTIME_VERSION = BP_VERSION;

function getOwnerWin(el: Element): Window {
  return el.ownerDocument?.defaultView ?? window;
}

function isInputEl(el: Element | null | undefined): el is HTMLInputElement {
  return Boolean(el && el.tagName === 'INPUT');
}

function isTextAreaEl(el: Element | null | undefined): el is HTMLTextAreaElement {
  return Boolean(el && el.tagName === 'TEXTAREA');
}

function isSelectEl(el: Element | null | undefined): el is HTMLSelectElement {
  return Boolean(el && el.tagName === 'SELECT');
}

function isLabelEl(el: Element | null | undefined): el is HTMLLabelElement {
  return Boolean(el && el.tagName === 'LABEL');
}

function isOptionEl(el: Element | null | undefined): el is HTMLOptionElement {
  return Boolean(el && el.tagName === 'OPTION');
}

function getComposedParent(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  if (root && typeof (root as ShadowRoot).host !== 'undefined' && (root as ShadowRoot).host instanceof Element) {
    return (root as ShadowRoot).host;
  }
  return null;
}

function isComposedDescendant(ancestor: Element, node: Node | null): boolean {
  let cur: Node | null = node;
  let hops = 0;
  while (cur && hops < 128) {
    if (cur === ancestor) return true;
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (typeof (cur as ShadowRoot).host !== 'undefined') {
      cur = (cur as ShadowRoot).host;
    } else {
      break;
    }
    hops++;
  }
  return false;
}

function getShadowRoot(el: Element | null | undefined): ShadowRoot | null {
  if (!el) return null;
  return el.shadowRoot ?? window.__bpShadowMap?.get(el) ?? null;
}

function deepElementFromPoint(doc: Document, x: number, y: number): Element | null {
  let cur = doc.elementFromPoint(x, y);
  let depth = 0;
  while (cur && depth < 16) {
    const sr = getShadowRoot(cur);
    if (!sr || typeof sr.elementFromPoint !== 'function') break;
    const inner = sr.elementFromPoint(x, y);
    if (!inner || inner === cur) break;
    cur = inner;
    depth++;
  }
  return cur;
}

function deepActiveElement(doc: Document): Element | null {
  let cur: Element | null = doc.activeElement;
  let depth = 0;
  while (cur && depth < 16) {
    const sr = getShadowRoot(cur);
    if (sr?.activeElement) {
      cur = sr.activeElement;
      depth++;
      continue;
    }
    if (cur.tagName === 'IFRAME') {
      try {
        const inner = (cur as HTMLIFrameElement).contentDocument?.activeElement;
        if (inner && inner !== cur) {
          cur = inner;
          depth++;
          continue;
        }
      } catch {
        break;
      }
    }
    break;
  }
  return cur;
}

function deepQueryByBpId(bpId: number, root: Document | ShadowRoot = document): Element | null {
  const direct = root.querySelector(`[data-bp-id="${bpId}"]`);
  if (direct) return direct;
  const all = root.querySelectorAll('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const sr = getShadowRoot(el);
    if (sr) {
      const found = deepQueryByBpId(bpId, sr);
      if (found) return found;
    }
    if (el.tagName === 'IFRAME') {
      try {
        const childDoc = (el as HTMLIFrameElement).contentDocument;
        if (childDoc) {
          const found = deepQueryByBpId(bpId, childDoc);
          if (found) return found;
        }
      } catch {
        // cross-origin iframe
      }
    }
  }
  return null;
}

function computeTopFrameOffset(ownerDoc: Document): { x: number; y: number } {
  let ox = 0;
  let oy = 0;
  let curWin: Window | null = ownerDoc.defaultView;
  let hops = 0;
  while (curWin && curWin !== window && hops < 16) {
    try {
      const frameEl = curWin.frameElement as HTMLElement | null;
      if (!frameEl) break;
      const r = frameEl.getBoundingClientRect();
      ox += r.left + (frameEl.clientLeft || 0);
      oy += r.top + (frameEl.clientTop || 0);
      curWin = frameEl.ownerDocument?.defaultView ?? curWin.parent;
    } catch {
      break;
    }
    hops++;
  }
  return { x: ox, y: oy };
}

function scrollEnclosingIframesIntoView(ownerDoc: Document): boolean {
  let scrolled = false;
  let curWin: Window | null = ownerDoc.defaultView;
  let hops = 0;
  while (curWin && curWin !== window && hops < 16) {
    try {
      const frameEl = curWin.frameElement as HTMLElement | null;
      if (!frameEl) break;
      const parentWin = frameEl.ownerDocument?.defaultView ?? curWin.parent;
      const r = frameEl.getBoundingClientRect();
      const pvh = parentWin?.innerHeight || 900;
      const pvw = parentWin?.innerWidth || 1440;
      if (r.top < 0 || r.bottom > pvh || r.left < 0 || r.right > pvw) {
        frameEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
        scrolled = true;
      }
      curWin = parentWin;
    } catch {
      break;
    }
    hops++;
  }
  return scrolled;
}

const TRACKED_DOM_EVENTS = new Set([
  'click',
  'dblclick',
  'contextmenu',
  'mouseenter',
  'mouseover',
  'dragstart',
]);

declare global {
  interface Window {
    __bpListenerMap?: WeakMap<EventTarget, Map<string, Set<unknown>> | Set<string>>;
    __bpShadowMap?: WeakMap<Element, ShadowRoot>;
    __bpEventHooked?: boolean;
    __bpShadowHooked?: boolean;
  }
}

function getTrackedEventTypes(el: EventTarget): Set<string> | undefined {
  const entry = window.__bpListenerMap?.get(el);
  if (!entry) return undefined;
  if (entry instanceof Set) return entry;
  return new Set(entry.keys());
}

function ensureNativeEventHook(): void {
  if (!window.__bpListenerMap) {
    window.__bpListenerMap = new WeakMap();
  }
  if (!window.__bpEventHooked && typeof EventTarget !== 'undefined') {
    window.__bpEventHooked = true;
    const map = window.__bpListenerMap;
    const origAdd = EventTarget.prototype.addEventListener;
    const origRemove = EventTarget.prototype.removeEventListener;

    EventTarget.prototype.addEventListener = function (
      type: string,
      listener: any,
      options?: boolean | AddEventListenerOptions
    ) {
      if (listener && TRACKED_DOM_EVENTS.has(type) && this instanceof Element) {
        let entry = map.get(this);
        if (!entry || entry instanceof Set) {
          const upgraded = new Map<string, Set<unknown>>();
          if (entry instanceof Set) {
            for (const prevType of entry) upgraded.set(prevType, new Set([true]));
          }
          entry = upgraded;
          map.set(this, entry);
        }
        let listeners = entry.get(type);
        if (!listeners) {
          listeners = new Set<unknown>();
          entry.set(type, listeners);
        }
        listeners.add(listener);
      }
      return origAdd.call(this, type, listener, options);
    };

    EventTarget.prototype.removeEventListener = function (
      type: string,
      listener: any,
      options?: boolean | EventListenerOptions
    ) {
      if (listener && TRACKED_DOM_EVENTS.has(type) && this instanceof Element) {
        const entry = map.get(this);
        if (entry instanceof Map) {
          const listeners = entry.get(type);
          if (listeners) {
            listeners.delete(listener);
            if (listeners.size === 0) entry.delete(type);
          }
        }
      }
      return origRemove.call(this, type, listener, options);
    };
  }
}

function ensureClosedShadowHook(): void {
  if (!window.__bpShadowMap) {
    window.__bpShadowMap = new WeakMap<Element, ShadowRoot>();
  }
  if (!window.__bpShadowHooked && typeof Element !== 'undefined' && typeof Element.prototype.attachShadow === 'function') {
    window.__bpShadowHooked = true;
    const shadowMap = window.__bpShadowMap;
    const origAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init: ShadowRootInit): ShadowRoot {
      const root = origAttachShadow.call(this, init);
      shadowMap.set(this, root);
      return root;
    };
  }
}

if (typeof window !== 'undefined') {
  ensureNativeEventHook();
  ensureClosedShadowHook();
}

const NATIVE_INTERACTIVE_TAGS = new Set([
  'BUTTON',
  'A',
  'INPUT',
  'SELECT',
  'TEXTAREA',
  'SUMMARY',
  'OPTION',
]);

const ARIA_INTERACTIVE_ROLES = new Set([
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

const SEMANTIC_LANDMARK_ROLES = new Set([
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'heading',
  'row',
  'cell',
  'columnheader',
  'navigation',
  'region',
]);

class BrowserPilotInPageRuntime {
  public readonly runtimeVersion = BP_RUNTIME_VERSION;
  private nextId = 1;
  private readonly elToId = new WeakMap<Element, number>();
  private readonly idToEl = new Map<number, WeakRef<Element>>();
  private deferAttrStamps: Array<[Element, number]> | null = null;
  public mutationSeq = 0;
  public lastMutationTs = performance.now();
  public clsScore = 0;
  public longTaskCount = 0;
  public maxLongTaskMs = 0;
  private observerInstalled = false;

  constructor() {
    this.installMutationTracker();
    this.installPerfTrackers();
  }

  private installPerfTrackers(): void {
    if (typeof PerformanceObserver === 'undefined') return;
    try {
      const supported = PerformanceObserver.supportedEntryTypes ?? [];
      if (supported.includes('layout-shift')) {
        const clsObs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as any[]) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              this.clsScore += entry.value;
            }
          }
        });
        clsObs.observe({ type: 'layout-shift', buffered: true });
      }
      if (supported.includes('longtask')) {
        const ltObs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration >= 100) {
              this.longTaskCount++;
              if (entry.duration > this.maxLongTaskMs) {
                this.maxLongTaskMs = Math.round(entry.duration);
              }
            }
          }
        });
        ltObs.observe({ type: 'longtask', buffered: true });
      }
    } catch {
      // Ignore unsupported PerformanceObserver entry types
    }
  }

  private installMutationTracker(): void {
    if (this.observerInstalled || typeof MutationObserver === 'undefined') return;
    const attach = () => {
      const root = document.documentElement;
      if (!root) {
        setTimeout(attach, 10);
        return;
      }
      const obs = new MutationObserver((records) => {
        for (const rec of records) {
          if (rec.type === 'attributes' && rec.attributeName === 'data-bp-id') {
            continue;
          }
          const targetEl = rec.target as Element;
          if (
            targetEl?.id === SOM_ROOT_ID ||
            targetEl?.id === HUD_ROOT_ID ||
            targetEl?.closest?.(`#${SOM_ROOT_ID}, #${HUD_ROOT_ID}`)
          ) {
            continue;
          }
          this.mutationSeq++;
          this.lastMutationTs = performance.now();
          break;
        }
      });
      obs.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      this.observerInstalled = true;
    };
    attach();
  }

  public getOrAssignId(el: Element): number {
    let id = this.elToId.get(el);
    if (!id) {
      id = this.nextId++;
      this.elToId.set(el, id);
    }
    this.idToEl.set(id, new WeakRef(el));
    if (el.getAttribute('data-bp-id') !== String(id)) {
      if (this.deferAttrStamps !== null) {
        this.deferAttrStamps.push([el, id]);
      } else {
        try {
          el.setAttribute('data-bp-id', String(id));
        } catch {
          // SVG or locked element fallback
        }
      }
    }
    return id;
  }

  public getElementById(bpId: number): Element | null {
    const ref = this.idToEl.get(bpId);
    const el = ref?.deref() ?? null;
    if (el && el.isConnected) return el;
    const fallback = deepQueryByBpId(bpId, document);
    if (fallback) {
      this.idToEl.set(bpId, new WeakRef(fallback));
    }
    return fallback;
  }

  public getActiveFocusBpId(): number | undefined {
    const active = deepActiveElement(document);
    if (!active || active === document.body || active === document.documentElement) {
      return undefined;
    }
    if (active.ownerDocument && (active === active.ownerDocument.body || active === active.ownerDocument.documentElement)) {
      if (!(active as HTMLElement).isContentEditable) return undefined;
    }
    return this.getOrAssignId(active);
  }

  private inspectFrameworkBinding(el: Element): {
    source?: 'react' | 'vue' | 'listener';
    triggers: Array<'click' | 'dblclick' | 'rightclick' | 'hover' | 'drag'>;
    labelHint?: string;
    disabledHint?: boolean;
  } {
    const triggerSet = new Set<'click' | 'dblclick' | 'rightclick' | 'hover' | 'drag'>();
    let source: 'react' | 'vue' | 'listener' | undefined;
    let labelHint: string | undefined;
    let disabledHint: boolean | undefined;

    const keys = Object.keys(el);
    for (const key of keys) {
      if (key.startsWith('__reactProps$') || key.startsWith('__reactFiber$')) {
        const raw = (el as any)[key];
        const props = key.startsWith('__reactProps$') ? raw : raw?.memoizedProps;
        if (props && typeof props === 'object') {
          if (
            typeof props.onClick === 'function' ||
            typeof props.onMouseDown === 'function' ||
            typeof props.onPointerDown === 'function' ||
            typeof props.onChange === 'function' ||
            typeof props.onSelect === 'function'
          ) {
            triggerSet.add('click');
            source = source ?? 'react';
          }
          if (
            typeof props.onDoubleClick === 'function' ||
            typeof props.onDoubleClickCapture === 'function'
          ) {
            triggerSet.add('dblclick');
            source = source ?? 'react';
          }
          if (typeof props.onContextMenu === 'function') {
            triggerSet.add('rightclick');
            source = source ?? 'react';
          }
          if (
            (typeof props.onMouseEnter === 'function' || typeof props.onMouseOver === 'function') &&
            !triggerSet.has('click')
          ) {
            triggerSet.add('hover');
            source = source ?? 'react';
          }
          if (typeof props.onDragStart === 'function' || props.draggable === true) {
            triggerSet.add('drag');
            source = source ?? 'react';
          }

          labelHint =
            labelHint ??
            (typeof props['aria-label'] === 'string'
              ? props['aria-label']
              : typeof props.title === 'string'
                ? props.title
                : typeof props.placeholder === 'string'
                  ? props.placeholder
                  : typeof props.label === 'string'
                    ? props.label
                    : undefined);
          if (props.disabled || props.isDisabled || props.loading) {
            disabledHint = true;
          }
        }
      } else if (key === '_vei') {
        // Vue 3 production runtime-dom event invokers (el._vei.onClick, el._vei.onDblclick, etc.)
        const vei = (el as any)._vei;
        if (vei && typeof vei === 'object') {
          if (vei.onClick?.value || vei.onMousedown?.value || vei.onChange?.value) {
            triggerSet.add('click');
            source = source ?? 'vue';
          }
          if (vei.onDblclick?.value) {
            triggerSet.add('dblclick');
            source = source ?? 'vue';
          }
          if (vei.onContextmenu?.value) {
            triggerSet.add('rightclick');
            source = source ?? 'vue';
          }
          if ((vei.onMouseenter?.value || vei.onMouseover?.value) && !triggerSet.has('click')) {
            triggerSet.add('hover');
            source = source ?? 'vue';
          }
          if (vei.onDragstart?.value) {
            triggerSet.add('drag');
            source = source ?? 'vue';
          }
        }
      } else if (key === '__vueParentComponent' || key === '__vnode' || key === '__vue__') {
        const vnode = (el as any).__vnode ?? (el as any).__vueParentComponent?.vnode;
        const props = vnode?.props;
        if (props && typeof props === 'object') {
          if (typeof props.onClick === 'function' || typeof props.onChange === 'function') {
            triggerSet.add('click');
            source = source ?? 'vue';
          }
          if (typeof props.onDblclick === 'function') {
            triggerSet.add('dblclick');
            source = source ?? 'vue';
          }
          if (typeof props.onContextmenu === 'function') {
            triggerSet.add('rightclick');
            source = source ?? 'vue';
          }
          if (typeof props.label === 'string') labelHint = labelHint ?? props.label;
          if (props.disabled) disabledHint = true;
        }
        const vue2Events = (el as any).__vue__?._events ?? (el as any).__vue__?.$listeners;
        if (vue2Events && typeof vue2Events === 'object') {
          if (vue2Events.click) {
            triggerSet.add('click');
            source = source ?? 'vue';
          }
          if (vue2Events.dblclick || vue2Events['row-dblclick']) {
            triggerSet.add('dblclick');
            source = source ?? 'vue';
          }
        }
      }
    }

    const htmlEl = el as HTMLElement;
    if (
      typeof htmlEl.onclick === 'function' ||
      el.hasAttribute('onclick') ||
      el.hasAttribute('@click') ||
      el.hasAttribute('ng-click')
    ) {
      triggerSet.add('click');
      source = source ?? 'listener';
    }
    if (
      typeof htmlEl.ondblclick === 'function' ||
      el.hasAttribute('ondblclick') ||
      el.hasAttribute('@dblclick') ||
      el.hasAttribute('v-on:dblclick') ||
      el.hasAttribute('(dblclick)') ||
      el.hasAttribute('ng-dblclick')
    ) {
      triggerSet.add('dblclick');
      source = source ?? 'listener';
    }
    if (typeof htmlEl.oncontextmenu === 'function' || el.hasAttribute('oncontextmenu')) {
      triggerSet.add('rightclick');
      source = source ?? 'listener';
    }
    if (el.getAttribute('draggable') === 'true') {
      triggerSet.add('drag');
      source = source ?? 'listener';
    }

    // Check native addEventListener WeakMap registry
    const nativeListeners = getTrackedEventTypes(el);
    if (nativeListeners) {
      if (nativeListeners.has('click')) {
        triggerSet.add('click');
        source = source ?? 'listener';
      }
      if (nativeListeners.has('dblclick')) {
        triggerSet.add('dblclick');
        source = source ?? 'listener';
      }
      if (nativeListeners.has('contextmenu')) {
        triggerSet.add('rightclick');
        source = source ?? 'listener';
      }
      if (nativeListeners.has('dragstart')) {
        triggerSet.add('drag');
        source = source ?? 'listener';
      }
      if (
        (nativeListeners.has('mouseenter') || nativeListeners.has('mouseover')) &&
        !triggerSet.has('click') &&
        !triggerSet.has('dblclick')
      ) {
        triggerSet.add('hover');
        source = source ?? 'listener';
      }
    }

    // Check explicit tooltip/title UX hint (e.g. title="双击进入详情" / "Double click to open")
    const titleAttr = el.getAttribute('title') || '';
    if (titleAttr && /(double[- ]?click|双击)/i.test(titleAttr)) {
      triggerSet.add('dblclick');
      source = source ?? 'listener';
    }

    return {
      source,
      triggers: Array.from(triggerSet),
      labelHint,
      disabledHint,
    };
  }

  /**
   * Checks whether a row/listitem inherits delegated dblclick/contextmenu from its enclosing
   * semantic table/list container (stopping strictly before root app mounts like #root/#app/body).
   */
  private inspectDelegatedRowTriggers(
    el: Element,
    inferredRole: string
  ): Array<'dblclick' | 'rightclick'> {
    if (
      inferredRole !== 'row' &&
      inferredRole !== 'treeitem' &&
      inferredRole !== 'listitem' &&
      inferredRole !== 'option'
    ) {
      return [];
    }
    const inherited: Array<'dblclick' | 'rightclick'> = [];
    let anc = el.parentElement;
    for (let hop = 0; hop < 3 && anc; hop++, anc = anc.parentElement) {
      const aTag = anc.tagName;
      if (aTag === 'BODY' || aTag === 'HTML') break;
      const aId = anc.id?.toLowerCase() ?? '';
      if (aId === 'root' || aId === 'app' || aId === '__next' || aId === '__nuxt') break;

      const isTableOrListContainer =
        aTag === 'TBODY' ||
        aTag === 'TABLE' ||
        aTag === 'UL' ||
        aTag === 'OL' ||
        anc.getAttribute('role') === 'grid' ||
        anc.getAttribute('role') === 'tree' ||
        anc.getAttribute('role') === 'listbox';

      if (isTableOrListContainer) {
        const ancFw = this.inspectFrameworkBinding(anc);
        if (ancFw.triggers.includes('dblclick') && !inherited.includes('dblclick')) {
          inherited.push('dblclick');
        }
        if (ancFw.triggers.includes('rightclick') && !inherited.includes('rightclick')) {
          inherited.push('rightclick');
        }
      }
    }
    return inherited;
  }

  private inferDefaultRole(el: Element, tag: string, inputType?: string): string {
    switch (tag) {
      case 'BUTTON':
        return 'button';
      case 'A':
        return el.hasAttribute('href') ? 'link' : 'generic';
      case 'SELECT':
        return 'combobox';
      case 'TEXTAREA':
        return 'textbox';
      case 'SUMMARY':
        return 'button';
      case 'OPTION':
        return 'option';
      case 'DIALOG':
        return 'dialog';
      case 'H1':
      case 'H2':
      case 'H3':
      case 'H4':
      case 'H5':
      case 'H6':
        return 'heading';
      case 'TR':
        return 'row';
      case 'TD':
        return 'cell';
      case 'TH':
        return 'columnheader';
      case 'INPUT': {
        switch (inputType) {
          case 'button':
          case 'submit':
          case 'reset':
            return 'button';
          case 'checkbox':
            return 'checkbox';
          case 'radio':
            return 'radio';
          case 'file':
            return 'fileinput';
          case 'range':
            return 'slider';
          case 'number':
            return 'spinbutton';
          case 'search':
            return 'searchbox';
          default:
            return 'textbox';
        }
      }
      default:
        return 'generic';
    }
  }

  private extractAccessibleName(el: Element, fwLabelHint?: string): string {
    const ariaLabel = el.getAttribute('aria-label')?.trim();
    if (ariaLabel) return ariaLabel;

    const labelledBy = el.getAttribute('aria-labelledby')?.trim();
    if (labelledBy) {
      const rootNode = el.getRootNode?.() as Document | ShadowRoot | undefined;
      const parts = labelledBy
        .split(/\s+/)
        .map(
          (id) =>
            (rootNode && typeof (rootNode as Document).getElementById === 'function'
              ? (rootNode as Document).getElementById(id)
              : null)?.textContent?.trim() ??
            el.ownerDocument?.getElementById(id)?.textContent?.trim() ??
            ''
        )
        .filter(Boolean);
      if (parts.length > 0) return parts.join(' ');
    }

    if (isInputEl(el) || isSelectEl(el) || isTextAreaEl(el)) {
      if (el.labels && el.labels.length > 0) {
        const labelText = Array.from(el.labels)
          .map((l) => l.textContent?.trim() ?? '')
          .filter(Boolean)
          .join(' ');
        if (labelText) return labelText;
      }
      if (isInputEl(el) && (el.type === 'submit' || el.type === 'button') && el.value) {
        return el.value.trim();
      }
    }

    const title = el.getAttribute('title')?.trim() || el.getAttribute('alt')?.trim();
    if (title) return title;

    if (fwLabelHint) return fwLabelHint.trim();

    const placeholder = el.getAttribute('placeholder')?.trim();
    const rawText = (el as HTMLElement).innerText || el.textContent || '';
    const compactText = rawText.replace(/\s+/g, ' ').trim();
    if (compactText && compactText.length <= 120) {
      return compactText;
    }
    if (placeholder) return placeholder;

    return compactText.slice(0, 120);
  }

  private describeElementShort(el: Element): string {
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const label =
      el.getAttribute('aria-label') ||
      el.id ||
      (typeof (el as HTMLElement).className === 'string'
        ? (el as HTMLElement).className.trim().split(/\s+/).slice(0, 2).join('.')
        : '');
    return label ? `${role}(${label.slice(0, 40)})` : role;
  }

  /**
   * 5-point Blink hit-test solver: verifies if element is truly clickable on top
   * and computes an unoccluded safe click coordinate even when center has a badge/overlay.
   */
  private computeHitTestAndOcclusion(
    el: Element,
    rect: { x: number; y: number; width: number; height: number },
    vw: number,
    vh: number,
    ownerDoc: Document,
    frameOffset: { x: number; y: number }
  ): {
    inViewport: boolean;
    occluded: boolean;
    safePoint?: { x: number; y: number };
    occludedByBpId?: number;
    occludedByDesc?: string;
  } {
    if (rect.width < 1 || rect.height < 1) {
      return { inViewport: false, occluded: false };
    }

    const visLeft = Math.max(0, rect.x);
    const visTop = Math.max(0, rect.y);
    const visRight = Math.min(vw, rect.x + rect.width);
    const visBottom = Math.min(vh, rect.y + rect.height);

    if (visRight - visLeft < 2 || visBottom - visTop < 2) {
      return { inViewport: false, occluded: false };
    }

    const cx = (visLeft + visRight) / 2;
    const cy = (visTop + visBottom) / 2;
    const insetX = Math.max(2, (visRight - visLeft) * 0.22);
    const insetY = Math.max(2, (visBottom - visTop) * 0.22);

    const samplePoints = [
      { x: cx, y: cy },
      { x: visLeft + Math.min(96, (visRight - visLeft) * 0.14), y: cy },
      { x: visLeft + insetX, y: visTop + insetY },
      { x: visRight - insetX, y: visTop + insetY },
      { x: visLeft + insetX, y: visBottom - insetY },
      { x: visRight - insetX, y: visBottom - insetY },
    ];

    const isContainerEl = !NATIVE_INTERACTIVE_TAGS.has(el.tagName);
    let blockerEl: Element | null = null;
    let fallbackValidPt: { x: number; y: number } | undefined;

    for (const pt of samplePoints) {
      const localX = pt.x - frameOffset.x;
      const localY = pt.y - frameOffset.y;
      const hit = deepElementFromPoint(ownerDoc, localX, localY);
      if (!hit) continue;

      if (hit === el || isComposedDescendant(el, hit) || isComposedDescendant(hit, el)) {
        // Also verify if inside iframe that top-level document doesn't occlude the iframe at (pt.x, pt.y)
        if (ownerDoc !== document) {
          const topHit = deepElementFromPoint(document, pt.x, pt.y);
          if (topHit && topHit.tagName !== 'IFRAME' && !topHit.querySelector('iframe')) {
            blockerEl = topHit;
            continue;
          }
        }

        const roundedPt = { x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10 };

        // If el is a row/card/container, avoid aiming at nested buttons/checkboxes/links when a clean cell surface exists!
        if (isContainerEl && hit !== el && isComposedDescendant(el, hit)) {
          const nestedInteractive = hit.closest(
            'button, a[href], input, select, textarea, [role="button"], [role="checkbox"], [role="switch"]'
          );
          if (nestedInteractive && nestedInteractive !== el && isComposedDescendant(el, nestedInteractive)) {
            fallbackValidPt = fallbackValidPt ?? roundedPt;
            continue;
          }
        }

        return {
          inViewport: true,
          occluded: false,
          safePoint: roundedPt,
        };
      }

      // Check associated <label for="..."> wrapping/overlapping input
      if (hit.tagName === 'LABEL' && (hit as HTMLLabelElement).control === el) {
        return {
          inViewport: true,
          occluded: false,
          safePoint: { x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10 },
        };
      }

      if (!blockerEl) blockerEl = hit;
    }

    if (fallbackValidPt) {
      return {
        inViewport: true,
        occluded: false,
        safePoint: fallbackValidPt,
      };
    }

    let occludedByBpId: number | undefined;
    let occludedByDesc: string | undefined;
    if (blockerEl) {
      const modalAncestor = blockerEl.closest('dialog, [role="dialog"], [role="alertdialog"], .modal');
      const attributionTarget = modalAncestor ?? blockerEl;
      occludedByBpId = this.getOrAssignId(attributionTarget);
      occludedByDesc = this.describeElementShort(attributionTarget);
    }

    return {
      inViewport: true,
      occluded: true,
      occludedByBpId,
      occludedByDesc,
    };
  }

  public scan(includeNonInteractiveText = true): InPageScanPayload {
    this.clearSomOverlay();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
    const vh = window.innerHeight || document.documentElement.clientHeight || 900;

    let totalDomNodes = 0;
    const nodes: RawProbedNode[] = [];
    let activeModalBpId: number | undefined;
    let focusedBpId: number | undefined;
    const activeEl = deepActiveElement(document);

    const visitRoot = (
      root: Document | ShadowRoot,
      ownerDoc: Document,
      frameOffset: { x: number; y: number },
      baseDepth: number,
      parentSemanticBpId?: number
    ) => {
      const startEl = root instanceof Document ? root.body ?? root.documentElement : root;
      if (!startEl) return;

      const walk = (el: Element, depth: number, currentParentBpId?: number) => {
        if (el.id === SOM_ROOT_ID || el.id === HUD_ROOT_ID) return;
        totalDomNodes++;

        const style = ownerDoc.defaultView?.getComputedStyle(el);
        if (style) {
          if (style.display === 'none') return;
        }

        const tag = el.tagName;
        const isHiddenVisibility = style?.visibility === 'hidden' || style?.opacity === '0';

        // Handle hidden <input type="file"> specially because custom upload buttons wrap hidden file inputs!
        const inputType = tag === 'INPUT' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : undefined;
        const isFileInput = inputType === 'file';

        const explicitRole = el.getAttribute('role')?.trim().toLowerCase() || undefined;
        const inferredRole = explicitRole ?? this.inferDefaultRole(el, tag, inputType);
        const fw = this.inspectFrameworkBinding(el);
        const delegatedTriggers = this.inspectDelegatedRowTriggers(el, inferredRole);
        const allTriggers = Array.from(new Set([...fw.triggers, ...delegatedTriggers]));
        const isContentEditable =
          (el as HTMLElement).isContentEditable &&
          (el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '');

        let interactive = false;
        let interactiveSource: RawProbedNode['interactiveSource'];

        if (NATIVE_INTERACTIVE_TAGS.has(tag)) {
          if (tag !== 'A' || el.hasAttribute('href') || fw.source || explicitRole) {
            interactive = true;
            interactiveSource = 'native';
          }
        }
        if (!interactive && explicitRole && ARIA_INTERACTIVE_ROLES.has(explicitRole)) {
          interactive = true;
          interactiveSource = 'aria';
        }
        if (!interactive && isContentEditable) {
          interactive = true;
          interactiveSource = 'editable';
        }
        if (!interactive && (fw.source || delegatedTriggers.length > 0)) {
          interactive = true;
          interactiveSource = fw.source ?? 'listener';
        }

        const rawRect = el.getBoundingClientRect();
        const rect = {
          x: Math.round((rawRect.left + frameOffset.x) * 10) / 10,
          y: Math.round((rawRect.top + frameOffset.y) * 10) / 10,
          width: Math.round(rawRect.width * 10) / 10,
          height: Math.round(rawRect.height * 10) / 10,
        };

        const isRowLike = inferredRole === 'row' || inferredRole === 'treeitem' || inferredRole === 'listitem';
        if (
          !interactive &&
          style?.cursor === 'pointer' &&
          rect.width >= 8 &&
          rect.height >= 8 &&
          rect.width <= (isRowLike ? vw + 40 : 700) &&
          rect.height <= 180
        ) {
          const hasInteractiveChild = isRowLike
            ? false
            : Boolean(el.querySelector('button, a, input, select, textarea, [role="button"]'));
          if (!hasInteractiveChild) {
            interactive = true;
            interactiveSource = 'cursor';
          }
        }

        const isModal =
          (inferredRole === 'dialog' ||
            inferredRole === 'alertdialog' ||
            el.classList.contains('modal')) &&
          rect.width > 50 &&
          rect.height > 50 &&
          !isHiddenVisibility;

        const isScrollContainer =
          el !== document.body &&
          el !== document.documentElement &&
          el.scrollHeight > el.clientHeight + 8 &&
          style !== undefined &&
          /(auto|scroll|overlay)/.test(style.overflowY);

        const isLandmark =
          isModal ||
          SEMANTIC_LANDMARK_ROLES.has(inferredRole) ||
          el.classList.contains('invalid-feedback') ||
          el.classList.contains('error-message') ||
          el.classList.contains('toast');

        let directText = '';
        const isAssociatedLabel = tag === 'LABEL' && Boolean((el as HTMLLabelElement).control);
        if (!interactive && !isAssociatedLabel && includeNonInteractiveText) {
          for (let i = 0; i < el.childNodes.length; i++) {
            const cn = el.childNodes[i];
            if (cn.nodeType === 3) {
              directText += cn.nodeValue ?? '';
            }
          }
          directText = directText.replace(/\s+/g, ' ').trim();
        }

        const shouldEmit =
          (!isHiddenVisibility || isFileInput) &&
          (interactive || isLandmark || isScrollContainer || (directText.length > 0 && rect.width > 0 && rect.height > 0));

        let nextParentBpId = currentParentBpId;

        if (shouldEmit && (rect.width > 0 || rect.height > 0 || isFileInput)) {
          const bpId = this.getOrAssignId(el);
          if (isModal) {
            activeModalBpId = bpId;
          }
          const isFocused = el === activeEl || el === ownerDoc.activeElement;
          if (isFocused) {
            focusedBpId = bpId;
          }

          const hit = isFileInput && (rect.width < 2 || rect.height < 2)
            ? { inViewport: true, occluded: false, safePoint: undefined }
            : this.computeHitTestAndOcclusion(el, rect, vw, vh, ownerDoc, frameOffset);

          const states: RawProbedNode['states'] = {};
          const disabled =
            (el as HTMLButtonElement).disabled === true ||
            el.getAttribute('aria-disabled') === 'true' ||
            Boolean(fw.disabledHint) ||
            el.classList.contains('disabled') ||
            el.classList.contains('is-disabled') ||
            el.classList.contains('is-loading');
          if (disabled) states.disabled = true;

          if (isInputEl(el) && (el.type === 'checkbox' || el.type === 'radio')) {
            states.checked = el.indeterminate ? 'mixed' : el.checked;
          } else if (el.hasAttribute('aria-checked')) {
            const ac = el.getAttribute('aria-checked');
            states.checked = ac === 'mixed' ? 'mixed' : ac === 'true';
          }

          if (el.hasAttribute('aria-expanded')) {
            states.expanded = el.getAttribute('aria-expanded') === 'true';
          } else if (tag === 'DETAILS') {
            states.expanded = (el as HTMLDetailsElement).open;
          }

          if (isOptionEl(el)) {
            states.selected = el.selected;
          } else if (el.getAttribute('aria-selected') === 'true') {
            states.selected = true;
          }

          if ((el as HTMLInputElement).required || el.getAttribute('aria-required') === 'true') {
            states.required = true;
          }
          if (
            el.getAttribute('aria-invalid') === 'true' ||
            el.classList.contains('is-invalid') ||
            (isInputEl(el) && !el.validity.valid && el.value.length > 0)
          ) {
            states.invalid = true;
          }
          if ((el as HTMLInputElement).readOnly || el.getAttribute('aria-readonly') === 'true') {
            states.readonly = true;
          }
          if (isFocused) states.focused = true;
          if (isContentEditable) states.editable = true;

          let value: string | undefined;
          if (isInputEl(el)) {
            if (el.type !== 'button' && el.type !== 'submit' && el.type !== 'checkbox' && el.type !== 'radio') {
              value = el.type === 'password' && el.value ? '********' : el.value;
            }
          } else if (isTextAreaEl(el)) {
            value = el.value;
          } else if (isSelectEl(el)) {
            const selectedOpt = el.selectedOptions?.[0];
            value = selectedOpt ? selectedOpt.text.trim() || el.value : el.value;
          } else if (isContentEditable) {
            value = ((el as HTMLElement).innerText || '').trim().slice(0, 200);
          }

          const name = interactive || isLandmark
            ? this.extractAccessibleName(el, fw.labelHint)
            : directText.slice(0, 140);

          const rawId = el.id?.trim();
          const domId = rawId && !rawId.startsWith('__bp_') ? rawId : undefined;
          const testId =
            el.getAttribute('data-testid') ||
            el.getAttribute('data-test') ||
            el.getAttribute('data-cy') ||
            undefined;

          nodes.push({
            bpId,
            tag: tag.toLowerCase(),
            inputType,
            domId,
            testId,
            explicitRole,
            inferredRole: !interactive && !isLandmark && directText ? 'text' : inferredRole,
            name,
            value,
            placeholder: el.getAttribute('placeholder') ?? undefined,
            description: el.getAttribute('aria-description') ?? undefined,
            interactive,
            interactiveSource,
            ...(allTriggers.length > 0 ? { triggers: allTriggers } : {}),
            rect,
            safePoint: hit.safePoint,
            inViewport: hit.inViewport,
            occluded: hit.occluded,
            occludedByBpId: hit.occludedByBpId,
            occludedByDesc: hit.occludedByDesc,
            states,
            depth,
            parentBpId: currentParentBpId,
            isModal,
            scrollable: isScrollContainer
              ? {
                  scrollTop: Math.round(el.scrollTop),
                  scrollLeft: Math.round(el.scrollLeft),
                  scrollHeight: Math.round(el.scrollHeight),
                  scrollWidth: Math.round(el.scrollWidth),
                  clientHeight: Math.round(el.clientHeight),
                  clientWidth: Math.round(el.clientWidth),
                }
              : undefined,
          });

          nextParentBpId = bpId;
        }

        // Pierce Open AND Closed Shadow DOM (via attachShadow preload hook!)
        const sr = getShadowRoot(el);
        if (sr) {
          for (let i = 0; i < sr.children.length; i++) {
            walk(sr.children[i], depth + 1, nextParentBpId);
          }
        }

        // Pierce Same-Origin Iframe seamlessly (e.g. TinyMCE rich text editor)
        if (tag === 'IFRAME') {
          try {
            const iframeEl = el as HTMLIFrameElement;
            const childDoc = iframeEl.contentDocument;
            if (childDoc) {
              const iframeRect = iframeEl.getBoundingClientRect();
              visitRoot(
                childDoc,
                childDoc,
                {
                  x: frameOffset.x + iframeRect.left + iframeEl.clientLeft,
                  y: frameOffset.y + iframeRect.top + iframeEl.clientTop,
                },
                depth + 1,
                nextParentBpId
              );
            }
          } catch {
            // Cross-origin iframe is handled via CDP OOP-iframe session multiplexer
          }
        }

        // Do not recurse inside leaf native controls like <button> or <a> unless they contain inputs
        if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') {
          return;
        }

        for (let i = 0; i < el.children.length; i++) {
          walk(el.children[i], depth + 1, nextParentBpId);
        }
      };

      if (startEl instanceof Element) {
        walk(startEl, baseDepth, parentSemanticBpId);
      } else {
        for (let i = 0; i < startEl.children.length; i++) {
          walk(startEl.children[i], baseDepth, parentSemanticBpId);
        }
      }
    };

    // Batch all data-bp-id attribute writes AFTER layout reads to prevent Forced Synchronous Layout thrashing!
    this.deferAttrStamps = [];
    let uiAnomalies: RawUiAnomaly[] = [];
    try {
      visitRoot(document, document, { x: 0, y: 0 }, 0, undefined);
      uiAnomalies = this.detectUiAnomalies(nodes, vw, activeModalBpId);
    } finally {
      const pending = this.deferAttrStamps;
      this.deferAttrStamps = null;
      if (pending) {
        for (let i = 0; i < pending.length; i++) {
          const [targetEl, id] = pending[i];
          try {
            if (targetEl.getAttribute('data-bp-id') !== String(id)) {
              targetEl.setAttribute('data-bp-id', String(id));
            }
          } catch {
            // SVG or locked element fallback
          }
        }
      }
    }

    return {
      url: location.href,
      title: document.title,
      viewport: { width: vw, height: vh },
      totalDomNodes,
      mutationSeq: this.mutationSeq,
      lastMutationTs: this.lastMutationTs,
      activeModalBpId,
      focusedBpId,
      nodes,
      uiAnomalies,
      perfMetrics: {
        cls: Math.round(this.clsScore * 1000) / 1000,
        longTaskCount: this.longTaskCount,
        maxLongTaskMs: this.maxLongTaskMs,
      },
    };
  }

  /**
   * Zero-LLM-Token UI Smell & Rendering Hygiene Scanner (< 1.5ms):
   * Catches dirty template interpolations (undefined / NaN / [object Object] / Invalid Date),
   * broken <img> tags, unintended full-page horizontal scrollbars, and colliding buttons.
   */
  private detectUiAnomalies(
    nodes: RawProbedNode[],
    vw: number,
    activeModalBpId?: number
  ): RawUiAnomaly[] {
    const anomalies: RawUiAnomaly[] = [];
    const dirtyRegex = /(?:^|[\s:：=,(])(\[object Object\]|Invalid Date|undefined|NaN)(?:$|[\s,.)!])/;

    for (const n of nodes) {
      if (n.occluded || n.tag === 'code' || n.tag === 'pre' || n.tag === 'script') continue;
      const sample = n.name || '';
      const m = dirtyRegex.exec(sample);
      if (m && anomalies.length < 10) {
        anomalies.push({
          kind: 'dirty_template_text',
          detail: `Visible dirty value "${m[1]}" in <${n.tag}> "${sample.slice(0, 60)}"`,
          bpId: n.bpId,
        });
      }
    }

    // Check broken images across light DOM, Shadow DOMs, and same-origin iframes
    const inspectImgsInRoot = (root: Document | ShadowRoot, ownerWin: Window) => {
      const imgs = root.querySelectorAll('img');
      for (let i = 0; i < imgs.length && anomalies.length < 12; i++) {
        const img = imgs[i] as HTMLImageElement;
        const rawSrc = img.getAttribute('src');
        if (!rawSrc || rawSrc.startsWith('data:')) continue;
        if (img.complete && img.naturalWidth === 0) {
          const st = ownerWin.getComputedStyle(img);
          if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
          const r = img.getBoundingClientRect();
          if (r.width >= 10 && r.height >= 10) {
            anomalies.push({
              kind: 'broken_image',
              detail: `Broken <img> (naturalWidth=0) src="${rawSrc.slice(0, 80)}"`,
              bpId: this.getOrAssignId(img),
            });
          }
        }
      }
      if (anomalies.length >= 12) return;
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length && anomalies.length < 12; i++) {
        const el = all[i];
        const sr = getShadowRoot(el);
        if (sr) inspectImgsInRoot(sr, ownerWin);
        if (el.tagName === 'IFRAME') {
          try {
            const childDoc = (el as HTMLIFrameElement).contentDocument;
            if (childDoc && childDoc.defaultView) {
              inspectImgsInRoot(childDoc, childDoc.defaultView);
            }
          } catch {
            // cross-origin iframe
          }
        }
      }
    };
    inspectImgsInRoot(document, window);

    // Check unintended page-level horizontal scrollbar leak
    const docEl = document.documentElement;
    if (docEl && document.body && docEl.scrollWidth > vw + 20) {
      const docOx = getComputedStyle(docEl).overflowX;
      const bodyOx = getComputedStyle(document.body).overflowX;
      if (docOx !== 'hidden' && bodyOx !== 'hidden' && docOx !== 'clip' && bodyOx !== 'clip') {
        anomalies.push({
          kind: 'horizontal_overflow',
          detail: `Unintended page horizontal overflow: scrollWidth=${docEl.scrollWidth}px > viewport=${vw}px`,
        });
      }
    }

    // Check overlapping sibling/nearby interactive buttons
    const candidateButtons = nodes.filter(
      (n) =>
        n.interactive &&
        n.inferredRole === 'button' &&
        n.rect.width >= 16 &&
        n.rect.height >= 16 &&
        (n.inViewport || activeModalBpId === undefined)
    );
    for (let i = 0; i < candidateButtons.length && i < 60 && anomalies.length < 15; i++) {
      const a = candidateButtons[i];
      const areaA = a.rect.width * a.rect.height;
      for (let j = i + 1; j < candidateButtons.length && j < 60; j++) {
        const b = candidateButtons[j];
        if (a.parentBpId === b.bpId || b.parentBpId === a.bpId) continue;
        // Skip if occluded by an unrelated modal/backdrop rather than colliding directly with each other
        const directButtonCollision =
          (!a.occluded && !b.occluded) ||
          a.occludedByBpId === b.bpId ||
          b.occludedByBpId === a.bpId;
        if (!directButtonCollision) continue;

        const ix = Math.max(0, Math.min(a.rect.x + a.rect.width, b.rect.x + b.rect.width) - Math.max(a.rect.x, b.rect.x));
        const iy = Math.max(0, Math.min(a.rect.y + a.rect.height, b.rect.y + b.rect.height) - Math.max(a.rect.y, b.rect.y));
        if (ix > 0 && iy > 0) {
          const interArea = ix * iy;
          const minArea = Math.min(areaA, b.rect.width * b.rect.height);
          if (interArea > minArea * 0.45) {
            anomalies.push({
              kind: 'button_overlap',
              detail: `Overlapping buttons (${Math.round((interArea / minArea) * 100)}% collision): "${a.name.slice(0, 25)}" & "${b.name.slice(0, 25)}"`,
              bpId: a.bpId,
            });
            break;
          }
        }
      }
    }

    return anomalies;
  }

  /**
   * Scrolls nearest scrollable ancestor(s) & window so target sits cleanly in center,
   * then re-evaluates hit-test coordinates.
   */
  public scrollElementIntoSafeView(bpId: number): {
    ok: boolean;
    scrolled: boolean;
    rect?: { x: number; y: number; width: number; height: number };
    safePoint?: { x: number; y: number };
    occluded?: boolean;
    occludedByDesc?: string;
  } {
    const el = this.getElementById(bpId);
    if (!el) return { ok: false, scrolled: false };

    const beforeRect = el.getBoundingClientRect();
    let scrolled = false;
    const ownerDoc = el.ownerDocument || document;
    const ownerWin = ownerDoc.defaultView || window;

    // Ensure enclosing iframe(s) are visible in top-level viewport before scrolling inside iframe
    if (ownerDoc !== document && scrollEnclosingIframesIntoView(ownerDoc)) {
      scrolled = true;
    }

    // Scroll nearest scrollable containers explicitly (crossing Shadow DOM host boundaries too!)
    let parent = getComposedParent(el);
    while (parent && parent !== ownerDoc.body && parent !== ownerDoc.documentElement) {
      const st = ownerWin.getComputedStyle(parent);
      if (parent.scrollHeight > parent.clientHeight + 4 && /(auto|scroll|overlay)/.test(st.overflowY)) {
        const pRect = parent.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        if (elRect.top < pRect.top + 16 || elRect.bottom > pRect.bottom - 16) {
          const targetOffset = elRect.top - pRect.top - pRect.height / 2 + elRect.height / 2;
          parent.scrollTop += targetOffset;
          scrolled = true;
        }
      }
      parent = getComposedParent(parent);
    }

    const midRect = el.getBoundingClientRect();
    const vw = window.innerWidth || 1440;
    const vh = window.innerHeight || 900;
    const localVw = ownerWin.innerWidth || vw;
    const localVh = ownerWin.innerHeight || vh;
    if (midRect.top < 8 || midRect.bottom > localVh - 8 || midRect.left < 0 || midRect.right > localVw) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
      scrolled = true;
    }

    const afterRect = el.getBoundingClientRect();
    if (Math.abs(afterRect.top - beforeRect.top) > 1 || Math.abs(afterRect.left - beforeRect.left) > 1) {
      scrolled = true;
    }

    const frameOffset = ownerDoc !== document ? computeTopFrameOffset(ownerDoc) : { x: 0, y: 0 };

    const rect = {
      x: Math.round((afterRect.left + frameOffset.x) * 10) / 10,
      y: Math.round((afterRect.top + frameOffset.y) * 10) / 10,
      width: Math.round(afterRect.width * 10) / 10,
      height: Math.round(afterRect.height * 10) / 10,
    };

    const hit = this.computeHitTestAndOcclusion(el, rect, vw, vh, ownerDoc, frameOffset);
    return {
      ok: true,
      scrolled,
      rect,
      safePoint: hit.safePoint,
      occluded: hit.occluded,
      occludedByDesc: hit.occludedByDesc,
    };
  }

  /**
   * Deep visibility-aware text check piercing Open/Closed Shadow DOMs and Same-Origin Iframes
   * (used by conditional waitForText / waitForHidden without missing Shadow DOM/iframe text).
   */
  public hasVisibleText(needle: string): boolean {
    const q = needle.trim().toLowerCase();
    if (!q) return false;

    const visit = (root: Document | ShadowRoot | Element, ownerWin: Window): boolean => {
      const start = root instanceof Document ? root.body ?? root.documentElement : root;
      if (!start) return false;

      const checkEl = (el: Element): boolean => {
        if (el.id === SOM_ROOT_ID || el.id === HUD_ROOT_ID) return false;
        const st = ownerWin.getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;

        let direct = '';
        for (let i = 0; i < el.childNodes.length; i++) {
          if (el.childNodes[i].nodeType === 3) direct += el.childNodes[i].nodeValue ?? '';
        }
        if (direct && direct.replace(/\s+/g, ' ').toLowerCase().includes(q)) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) return true;
        }
        if ((isInputEl(el) || isTextAreaEl(el)) && el.type !== 'password' && el.value.toLowerCase().includes(q)) {
          return true;
        }

        const sr = getShadowRoot(el);
        if (sr && visit(sr, ownerWin)) return true;

        if (el.tagName === 'IFRAME') {
          try {
            const childDoc = (el as HTMLIFrameElement).contentDocument;
            if (childDoc && childDoc.defaultView && visit(childDoc, childDoc.defaultView)) return true;
          } catch {
            // cross-origin iframe
          }
        }

        for (let i = 0; i < el.children.length; i++) {
          if (checkEl(el.children[i])) return true;
        }
        return false;
      };

      if (start instanceof Element) {
        return checkEl(start);
      }
      for (let i = 0; i < start.children.length; i++) {
        if (checkEl(start.children[i])) return true;
      }
      return false;
    };

    return visit(document, window);
  }

  /**
   * Virtual-List / Long-Page Semantic Scroll-To-Find:
   * Steps through a scrollable container (or document) in 1 single RPC until matching text
   * mounts into the DOM. Pierces Open/Closed Shadow DOMs & same-origin iframes, wraps around
   * from top if list was already scrolled past target, and also sweeps horizontal virtual columns.
   */
  public async scrollToFind(
    query: string,
    containerBpId?: number,
    maxSteps = 60
  ): Promise<{
    found: boolean;
    stepsScrolled: number;
    scrolledToEnd: boolean;
    matchedBpId?: number;
    matchedText?: string;
  }> {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return { found: false, stepsScrolled: 0, scrolledToEnd: false };
    }
    const clampedMax = Math.max(1, Math.min(250, Number(maxSteps) || 60));

    let container: Element | null = containerBpId ? this.getElementById(containerBpId) : null;
    if (!container) {
      let best: Element | null = null;
      let bestRange = 0;
      const collectScrollables = (root: Document | ShadowRoot, ownerWin: Window) => {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          const cand = all[i];
          if (cand === document.body || cand === document.documentElement) continue;
          const rangeY = cand.scrollHeight - cand.clientHeight;
          const rangeX = cand.scrollWidth - cand.clientWidth;
          const range = Math.max(rangeY, rangeX);
          if (range > 40) {
            const st = ownerWin.getComputedStyle(cand);
            if (
              (rangeY > 40 && /(auto|scroll|overlay)/.test(st.overflowY)) ||
              (rangeX > 40 && /(auto|scroll|overlay)/.test(st.overflowX))
            ) {
              if (range > bestRange) {
                bestRange = range;
                best = cand;
              }
            }
          }
          const sr = getShadowRoot(cand);
          if (sr) collectScrollables(sr, ownerWin);
        }
      };
      collectScrollables(document, window);
      container = best ?? document.scrollingElement ?? document.documentElement;
    }

    const waitTwoFrames = () =>
      new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

    const searchIn = (root: Element | ShadowRoot | Document, ownerWin: Window): { bpId: number; text: string } | null => {
      const scanRoot = root === document.documentElement ? document.body ?? root : root;
      const checkNode = (node: Element): { bpId: number; text: string } | null => {
        if (node.id === SOM_ROOT_ID || node.id === HUD_ROOT_ID) return null;
        const st = ownerWin.getComputedStyle(node);
        if (st.display === 'none' || st.visibility === 'hidden') return null;

        let direct = '';
        for (let i = 0; i < node.childNodes.length; i++) {
          if (node.childNodes[i].nodeType === 3) direct += node.childNodes[i].nodeValue ?? '';
        }
        const label = (
          node.getAttribute('aria-label') ||
          node.getAttribute('title') ||
          direct ||
          (isInputEl(node) ? node.value : '')
        )
          .replace(/\s+/g, ' ')
          .trim();
        if (label && label.toLowerCase().includes(needle)) {
          const r = node.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            const bpId = this.getOrAssignId(node);
            node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
            return { bpId, text: label.slice(0, 120) };
          }
        }

        const sr = getShadowRoot(node);
        if (sr) {
          const inner = searchIn(sr, ownerWin);
          if (inner) return inner;
        }
        if (node.tagName === 'IFRAME') {
          try {
            const childDoc = (node as HTMLIFrameElement).contentDocument;
            if (childDoc && childDoc.defaultView) {
              const inner = searchIn(childDoc, childDoc.defaultView);
              if (inner) return inner;
            }
          } catch {
            // cross-origin
          }
        }

        for (let i = 0; i < node.children.length; i++) {
          const found = checkNode(node.children[i]);
          if (found) return found;
        }
        return null;
      };

      if (scanRoot instanceof Element) {
        return checkNode(scanRoot);
      }
      for (let i = 0; i < scanRoot.children.length; i++) {
        const found = checkNode(scanRoot.children[i]);
        if (found) return found;
      }
      return null;
    };

    const ownerWin = getOwnerWin(container);
    const initialHit = searchIn(container, ownerWin);
    if (initialHit) {
      return {
        found: true,
        stepsScrolled: 0,
        scrolledToEnd: false,
        matchedBpId: initialHit.bpId,
        matchedText: initialHit.text,
      };
    }

    const startScrollTop = container.scrollTop;
    const startScrollLeft = container.scrollLeft;
    let steps = 0;
    let scrolledToEnd = false;
    const stepY = Math.max(120, Math.round((container.clientHeight || window.innerHeight || 600) * 0.78));

    // Phase 1: Vertical sweep downward
    for (; steps < clampedMax; ) {
      const prevTop = container.scrollTop;
      container.scrollTop = prevTop + stepY;
      container.dispatchEvent(new Event('scroll', { bubbles: false }));
      steps++;
      await waitTwoFrames();

      const hit = searchIn(container, ownerWin);
      if (hit) {
        return { found: true, stepsScrolled: steps, scrolledToEnd: false, matchedBpId: hit.bpId, matchedText: hit.text };
      }
      if (Math.abs(container.scrollTop - prevTop) < 2) {
        scrolledToEnd = true;
        break;
      }
    }

    // Phase 2: Wrap-around from top if list started scrolled down (catches targets ABOVE initial scroll position!)
    if (startScrollTop > 10 && steps < clampedMax) {
      container.scrollTop = 0;
      container.dispatchEvent(new Event('scroll', { bubbles: false }));
      steps++;
      await waitTwoFrames();
      const topHit = searchIn(container, ownerWin);
      if (topHit) {
        return { found: true, stepsScrolled: steps, scrolledToEnd: false, matchedBpId: topHit.bpId, matchedText: topHit.text };
      }
      while (steps < clampedMax && container.scrollTop < startScrollTop - 8) {
        const prevTop = container.scrollTop;
        container.scrollTop = Math.min(startScrollTop, prevTop + stepY);
        container.dispatchEvent(new Event('scroll', { bubbles: false }));
        steps++;
        await waitTwoFrames();
        const hit = searchIn(container, ownerWin);
        if (hit) {
          return { found: true, stepsScrolled: steps, scrolledToEnd: false, matchedBpId: hit.bpId, matchedText: hit.text };
        }
        if (Math.abs(container.scrollTop - prevTop) < 2) break;
      }
    }

    // Phase 3: Horizontal sweep for wide virtualized grids (AG Grid / DataTables with virtual columns)
    if (container.scrollWidth > container.clientWidth + 20 && steps < clampedMax) {
      container.scrollTop = startScrollTop;
      const stepX = Math.max(120, Math.round((container.clientWidth || window.innerWidth || 800) * 0.75));
      let sweptEnd = false;
      while (steps < clampedMax) {
        const prevLeft = container.scrollLeft;
        container.scrollLeft = prevLeft + stepX;
        container.dispatchEvent(new Event('scroll', { bubbles: false }));
        steps++;
        await waitTwoFrames();
        const hit = searchIn(container, ownerWin);
        if (hit) {
          return { found: true, stepsScrolled: steps, scrolledToEnd: false, matchedBpId: hit.bpId, matchedText: hit.text };
        }
        if (Math.abs(container.scrollLeft - prevLeft) < 2) {
          sweptEnd = true;
          break;
        }
      }
      if (sweptEnd && startScrollLeft > 10 && steps < clampedMax) {
        container.scrollLeft = 0;
        container.dispatchEvent(new Event('scroll', { bubbles: false }));
        steps++;
        await waitTwoFrames();
        const hit = searchIn(container, ownerWin);
        if (hit) {
          return { found: true, stepsScrolled: steps, scrolledToEnd: false, matchedBpId: hit.bpId, matchedText: hit.text };
        }
      }
    }

    return { found: false, stepsScrolled: steps, scrolledToEnd };
  }

  /**
   * Framework-safe value synchronization defeating React _valueTracker, Vue v-model,
   * and Rich-Text Editor (TinyMCE / Quill) instance state traps.
   */
  public syncValue(bpId: number, value: string): {
    ok: boolean;
    previousValue?: string;
    currentValue?: string;
    needsPortalSelect?: boolean;
    needsKeystrokeFallback?: boolean;
    reason?: string;
  } {
    let el = this.getElementById(bpId);
    if (!el) return { ok: false, reason: 'Element detached' };

    // Detect non-native Portal Combobox / Custom Select triggers (AntD, MUI, Radix, HeadlessUI, Bootstrap)
    const roleAttr = el.getAttribute('role')?.toLowerCase();
    const hasPopup = el.getAttribute('aria-haspopup')?.toLowerCase();
    if (
      !isSelectEl(el) &&
      !(isInputEl(el) && el.type !== 'button' && !roleAttr) &&
      (roleAttr === 'combobox' ||
        hasPopup === 'listbox' ||
        hasPopup === 'menu' ||
        el.classList.contains('ant-select') ||
        el.classList.contains('ant-select-selector') ||
        el.classList.contains('dropdown-toggle'))
    ) {
      return { ok: false, needsPortalSelect: true, reason: 'Custom portal combobox' };
    }

    // Auto-forward <label for="..."> or wrapper container to its underlying form control
    if (isLabelEl(el) && el.control) {
      el = el.control;
    } else if (
      !isInputEl(el) &&
      !isTextAreaEl(el) &&
      !isSelectEl(el) &&
      !(el as HTMLElement).isContentEditable
    ) {
      const nestedInput = el.querySelector('input:not([type="hidden"]), textarea, select');
      if (nestedInput) el = nestedInput;
    }

    (el as HTMLElement).focus();

    // Rich-text editor instance direct API probe (TinyMCE / Quill)
    const winAny = getOwnerWin(el) as any;
    const parentWinAny = window.parent as any;
    if (el.id && winAny.tinymce?.get?.(el.id)) {
      const ed = winAny.tinymce.get(el.id);
      const prev = ed.getContent({ format: 'text' });
      ed.setContent(value);
      ed.fire('change');
      return { ok: true, previousValue: prev, currentValue: value };
    }
    if (ownerIsIframeBody(el) && parentWinAny && parentWinAny !== window && parentWinAny.tinymce?.activeEditor) {
      const ed = parentWinAny.tinymce.activeEditor;
      const prev = ed.getContent({ format: 'text' });
      ed.setContent(value);
      ed.fire('change');
      return { ok: true, previousValue: prev, currentValue: value };
    }
    const quillContainer = (el as any).__quill ? el : el.closest?.('.ql-container');
    if (quillContainer && (quillContainer as any).__quill) {
      const q = (quillContainer as any).__quill;
      const prev = q.getText();
      q.setText(value);
      return { ok: true, previousValue: prev, currentValue: value };
    }

    if (isInputEl(el) || isTextAreaEl(el)) {
      const previousValue = el.value;
      const ownerWin = getOwnerWin(el) as any;
      const proto = isTextAreaEl(el)
        ? ownerWin.HTMLTextAreaElement?.prototype ?? window.HTMLTextAreaElement.prototype
        : ownerWin.HTMLInputElement?.prototype ?? window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

      if (nativeSetter) {
        nativeSetter.call(el, value);
      } else {
        el.value = value;
      }

      // Reset React 16-19 internal _valueTracker AFTER setting DOM value so React sees old != new on input event
      const tracker = (el as any)._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        tracker.setValue(previousValue);
      }

      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, data: value, inputType: 'insertText' }));
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

      // Check if masked input / custom datepicker rejected or wiped our direct value assignment
      if (value.length > 0 && el.value !== value) {
        return {
          ok: false,
          previousValue,
          currentValue: el.value,
          needsKeystrokeFallback: true,
          reason: `Direct value assignment yielded "${el.value}" instead of "${value}"`,
        };
      }

      return { ok: true, previousValue, currentValue: el.value };
    }

    if (isSelectEl(el)) {
      const previousValue = el.value;
      let matchedOpt: HTMLOptionElement | undefined;
      for (const opt of Array.from(el.options)) {
        if (opt.value === value || opt.text.trim() === value || opt.label.trim() === value) {
          matchedOpt = opt;
          break;
        }
      }
      if (!matchedOpt) {
        const lower = value.toLowerCase();
        matchedOpt = Array.from(el.options).find(
          (o) => o.text.trim().toLowerCase().includes(lower) || o.value.toLowerCase() === lower
        );
      }
      if (!matchedOpt) {
        return {
          ok: false,
          reason: `Option "${value}" not found in <select>. Available: ${Array.from(el.options)
            .map((o) => `${o.text.trim()}(${o.value})`)
            .slice(0, 12)
            .join(', ')}`,
        };
      }

      const ownerWin = getOwnerWin(el) as any;
      const selectProto = ownerWin.HTMLSelectElement?.prototype ?? window.HTMLSelectElement.prototype;
      const nativeSelectSetter = Object.getOwnPropertyDescriptor(selectProto, 'value')?.set;
      const tracker = (el as any)._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        tracker.setValue(previousValue);
      }
      if (nativeSelectSetter) {
        nativeSelectSetter.call(el, matchedOpt.value);
      } else {
        el.value = matchedOpt.value;
      }
      matchedOpt.selected = true;

      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, previousValue, currentValue: el.value };
    }

    if ((el as HTMLElement).isContentEditable) {
      const htmlEl = el as HTMLElement;
      const previousValue = htmlEl.innerText;
      htmlEl.innerText = value;
      htmlEl.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertText' }));
      htmlEl.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, previousValue, currentValue: htmlEl.innerText };
    }

    return { ok: false, reason: `Element <${el.tagName.toLowerCase()}> is not a fillable control` };
  }

  /**
   * Human-like progressive character streaming for headed mode:
   * Streams characters at natural human typing cadence with live caret progression,
   * preserving React _valueTracker sync & firing 'change' once upon completion.
   */
  public async syncValueHumanized(
    bpId: number,
    value: string,
    charDelayMs = 28
  ): Promise<{
    ok: boolean;
    previousValue?: string;
    currentValue?: string;
    needsPortalSelect?: boolean;
    needsKeystrokeFallback?: boolean;
    reason?: string;
  }> {
    if (charDelayMs <= 0 || value.length === 0) {
      return this.syncValue(bpId, value);
    }

    let el = this.getElementById(bpId);
    if (!el) return { ok: false, reason: 'Target element detached from DOM' };

    if (isLabelEl(el) && el.control) {
      el = el.control;
    } else if (
      !isInputEl(el) &&
      !isTextAreaEl(el) &&
      !isSelectEl(el) &&
      !(el as HTMLElement).isContentEditable
    ) {
      const nestedInput = el.querySelector('input:not([type="hidden"]), textarea, select');
      if (nestedInput) el = nestedInput;
    }

    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const atomicTypes = new Set(['date', 'datetime-local', 'month', 'time', 'week', 'color', 'range', 'file']);

    // Delegate non-streamable controls (select, custom combobox, TinyMCE/Quill, date/color inputs) to atomic syncValue
    const winAny = getOwnerWin(el) as any;
    const isRichApi =
      (el.id && winAny.tinymce?.get?.(el.id)) ||
      (el as any).__quill ||
      el.closest?.('.ql-container');

    if (
      isRichApi ||
      isSelectEl(el) ||
      (isInputEl(el) && atomicTypes.has((el.type || 'text').toLowerCase()))
    ) {
      return this.syncValue(bpId, value);
    }

    if (isInputEl(el) || isTextAreaEl(el)) {
      el.focus();
      const initialPreviousValue = el.value;
      const ownerWin = getOwnerWin(el) as any;
      const proto = isTextAreaEl(el)
        ? ownerWin.HTMLTextAreaElement?.prototype ?? window.HTMLTextAreaElement.prototype
        : ownerWin.HTMLInputElement?.prototype ?? window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const tracker = (el as any)._valueTracker;

      if (initialPreviousValue.length > 0 && initialPreviousValue !== value) {
        try {
          el.setSelectionRange(0, initialPreviousValue.length);
        } catch {
          // number/email inputs may not support setSelectionRange
        }
        await sleep(Math.min(75, charDelayMs * 2));
      }

      const maxVisualTicks = 48;
      const chunkSize = Math.max(1, Math.ceil(value.length / maxVisualTicks));

      for (let pos = chunkSize; ; pos = Math.min(value.length, pos + chunkSize)) {
        const partial = value.slice(0, pos);
        const addedChunk = partial.slice(Math.max(0, pos - chunkSize));
        const prevStepVal = el.value;

        if (nativeSetter) {
          nativeSetter.call(el, partial);
        } else {
          el.value = partial;
        }
        if (tracker && typeof tracker.setValue === 'function') {
          tracker.setValue(prevStepVal);
        }
        try {
          el.setSelectionRange(partial.length, partial.length);
        } catch {
          // ignore on input[type="number"|"email"]
        }

        el.dispatchEvent(
          new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            data: addedChunk,
            inputType: 'insertText',
          })
        );
        el.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            data: addedChunk,
            inputType: 'insertText',
          })
        );

        // Immediately bail out to physical keystroke stream on slice #1 if masked input rejected direct value!
        if (pos === chunkSize && partial.length > 0 && el.value !== partial) {
          return {
            ok: false,
            previousValue: initialPreviousValue,
            currentValue: el.value,
            needsKeystrokeFallback: true,
            reason: `Masked input rejected direct value "${partial}"`,
          };
        }

        if (pos >= value.length) break;
        const jitter = Math.round((Math.random() - 0.5) * Math.min(12, charDelayMs * 0.4));
        await sleep(Math.max(12, charDelayMs + jitter));
      }

      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, previousValue: initialPreviousValue, currentValue: el.value };
    }

    if ((el as HTMLElement).isContentEditable) {
      const htmlEl = el as HTMLElement;
      htmlEl.focus();
      const initialPreviousValue = htmlEl.innerText;
      const maxVisualTicks = 48;
      const chunkSize = Math.max(1, Math.ceil(value.length / maxVisualTicks));

      for (let pos = chunkSize; ; pos = Math.min(value.length, pos + chunkSize)) {
        const partial = value.slice(0, pos);
        htmlEl.innerText = partial;
        htmlEl.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            data: partial,
            inputType: 'insertText',
          })
        );
        if (pos >= value.length) break;
        await sleep(charDelayMs);
      }
      htmlEl.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, previousValue: initialPreviousValue, currentValue: htmlEl.innerText };
    }

    return this.syncValue(bpId, value);
  }

  /**
   * Synthesizes real File objects + DataTransfer drop events for custom React/Vue dropzones.
   */
  public dispatchFileDrop(
    bpId: number,
    filesPayload: Array<{ name: string; mimeType: string; base64: string }>
  ): { ok: boolean; mode: string } {
    const el = this.getElementById(bpId);
    if (!el) return { ok: false, mode: 'detached' };

    const dt = new DataTransfer();
    for (const f of filesPayload) {
      const binStr = atob(f.base64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) {
        bytes[i] = binStr.charCodeAt(i);
      }
      const file = new File([bytes], f.name, { type: f.mimeType });
      dt.items.add(file);
    }

    // Check if element itself or child is <input type="file">
    const fileInput =
      isInputEl(el) && el.type === 'file'
        ? el
        : (el.querySelector('input[type="file"]') as HTMLInputElement | null);

    if (fileInput) {
      const tracker = (fileInput as any)._valueTracker;
      if (tracker && typeof tracker.setValue === 'function') {
        tracker.setValue('');
      }
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { ok: true, mode: 'file-input' };
    }

    for (const evtName of ['dragenter', 'dragover', 'drop'] as const) {
      const evt = new DragEvent(evtName, {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
      });
      el.dispatchEvent(evt);
    }
    return { ok: true, mode: 'drag-drop' };
  }

  /**
   * Synthesizes full HTML5 DragEvent sequence (dragstart -> dragenter -> dragover -> drop -> dragend)
   * with a shared DataTransfer object — fallback when physical mouse drag doesn't trigger OS DnD
   * (e.g. headless Chromium or Firefox WebDriver BiDi).
   */
  public dispatchHtml5DragDrop(srcBpId: number, dstBpId: number): { ok: boolean; reason?: string } {
    const src = this.getElementById(srcBpId);
    const dst = this.getElementById(dstBpId);
    if (!src || !dst) return { ok: false, reason: 'Source or destination element detached' };

    const dt = new DataTransfer();
    const srcRect = src.getBoundingClientRect();
    const dstRect = dst.getBoundingClientRect();

    src.dispatchEvent(
      new DragEvent('dragstart', {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
        clientX: srcRect.left + srcRect.width / 2,
        clientY: srcRect.top + srcRect.height / 2,
      })
    );
    dst.dispatchEvent(
      new DragEvent('dragenter', {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
        clientX: dstRect.left + dstRect.width / 2,
        clientY: dstRect.top + dstRect.height / 2,
      })
    );
    dst.dispatchEvent(
      new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
        clientX: dstRect.left + dstRect.width / 2,
        clientY: dstRect.top + dstRect.height / 2,
      })
    );
    dst.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
        clientX: dstRect.left + dstRect.width / 2,
        clientY: dstRect.top + dstRect.height / 2,
      })
    );
    src.dispatchEvent(
      new DragEvent('dragend', {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
        clientX: dstRect.left + dstRect.width / 2,
        clientY: dstRect.top + dstRect.height / 2,
      })
    );
    return { ok: true };
  }

  /**
   * Detects if an open searchable/async combobox exposes a visible text search <input>
   * (e.g. AntD Select showSearch, MUI Autocomplete, Radix Command/Combobox) so `select`
   * can type a filter query before locating the option!
   */
  public findPortalSearchInput(triggerBpId?: number): { found: boolean; inputBpId?: number } {
    const triggerEl = triggerBpId ? this.getElementById(triggerBpId) : null;
    const isUsableInput = (cand: Element | null): cand is HTMLInputElement => {
      if (!cand || !isInputEl(cand)) return false;
      const t = (cand.type || 'text').toLowerCase();
      if (t !== 'text' && t !== 'search' && t !== '') return false;
      if (cand.disabled || cand.readOnly) return false;
      const st = getOwnerWin(cand).getComputedStyle(cand);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = cand.getBoundingClientRect();
      return r.width >= 4 && r.height >= 4;
    };

    if (isUsableInput(triggerEl)) {
      return { found: true, inputBpId: this.getOrAssignId(triggerEl) };
    }
    if (triggerEl) {
      const nested = triggerEl.querySelector('input[type="search"], input[type="text"], input:not([type])');
      if (isUsableInput(nested)) {
        return { found: true, inputBpId: this.getOrAssignId(nested) };
      }
      const controlledId = triggerEl.getAttribute('aria-controls') || triggerEl.getAttribute('aria-owns');
      if (controlledId) {
        const popup = triggerEl.ownerDocument?.getElementById(controlledId);
        const popInput = popup?.querySelector('input[type="search"], input[type="text"], input:not([type])') ?? null;
        if (isUsableInput(popInput)) {
          return { found: true, inputBpId: this.getOrAssignId(popInput) };
        }
      }
    }

    const active = deepActiveElement(document);
    if (isUsableInput(active)) {
      return { found: true, inputBpId: this.getOrAssignId(active) };
    }

    return { found: false };
  }

  /**
   * Locates a matching option inside an open floating Portal / Listbox / Menu
   * (AntD Select, MUI Autocomplete, Radix, HeadlessUI, Bootstrap Dropdown, Web Components Shadow DOM).
   */
  public findPortalOption(
    optionText: string,
    triggerBpId?: number
  ): { found: boolean; x?: number; y?: number; matchedText?: string; reason?: string } {
    const triggerEl = triggerBpId ? this.getElementById(triggerBpId) : null;
    const selector = [
      '[role="option"]',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '[role="treeitem"]',
      '.ant-select-item-option',
      '.el-select-dropdown__item',
      '.MuiAutocomplete-option',
      '.MuiMenuItem-root',
      '.dropdown-menu.show .dropdown-item',
      '[role="listbox"] li',
      '[data-radix-popper-content-wrapper] [data-value]',
    ].join(', ');

    const isVisibleOption = (el: Element): boolean => {
      if (el === triggerEl) return false;
      const st = getOwnerWin(el).getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    };

    const rawCandidates: Element[] = [];
    const seen = new Set<Element>();
    const pushCandidate = (el: Element) => {
      if (!seen.has(el) && isVisibleOption(el)) {
        seen.add(el);
        rawCandidates.push(el);
      }
    };

    // Priority 1: Options inside explicit aria-controls / aria-owns popup container
    if (triggerEl) {
      const ctrlIds = (triggerEl.getAttribute('aria-controls') || triggerEl.getAttribute('aria-owns') || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const rootNode = triggerEl.getRootNode?.() as Document | ShadowRoot | undefined;
      for (const cid of ctrlIds) {
        const container =
          (rootNode && typeof (rootNode as Document).getElementById === 'function'
            ? (rootNode as Document).getElementById(cid)
            : null) ?? triggerEl.ownerDocument?.getElementById(cid);
        if (container) {
          container.querySelectorAll(selector).forEach(pushCandidate);
        }
      }
    }

    // Priority 2: Deep recursive collection piercing Open/Closed Shadow DOMs & same-origin iframes
    const collectFromRoot = (root: Document | ShadowRoot) => {
      root.querySelectorAll(selector).forEach(pushCandidate);
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        const sr = getShadowRoot(el);
        if (sr) collectFromRoot(sr);
        if (el.tagName === 'IFRAME') {
          try {
            const childDoc = (el as HTMLIFrameElement).contentDocument;
            if (childDoc) collectFromRoot(childDoc);
          } catch {
            // cross-origin iframe
          }
        }
      }
    };
    collectFromRoot(document);

    if (rawCandidates.length === 0) {
      return { found: false, reason: 'No visible dropdown portal options mounted in DOM' };
    }

    const targetTrim = optionText.trim();
    const targetLower = targetTrim.toLowerCase();

    const getLabel = (el: Element) =>
      (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.getAttribute('data-value') ||
        (el as HTMLElement).innerText ||
        el.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();

    let chosen =
      rawCandidates.find((el) => getLabel(el) === targetTrim) ??
      rawCandidates.find((el) => getLabel(el).toLowerCase() === targetLower) ??
      rawCandidates.find((el) => getLabel(el).toLowerCase().includes(targetLower));

    if (!chosen) {
      const sample = rawCandidates
        .slice(0, 10)
        .map((el) => `"${getLabel(el)}"`)
        .join(', ');
      return {
        found: false,
        reason: `Option "${optionText}" not found in open dropdown. Visible options: ${sample}`,
      };
    }

    const chosenBpId = this.getOrAssignId(chosen);
    const viewInfo = this.scrollElementIntoSafeView(chosenBpId);
    const pt = viewInfo.safePoint ?? {
      x: (viewInfo.rect?.x ?? 0) + (viewInfo.rect?.width ?? 10) / 2,
      y: (viewInfo.rect?.y ?? 0) + (viewInfo.rect?.height ?? 10) / 2,
    };

    return {
      found: true,
      x: pt.x,
      y: pt.y,
      matchedText: getLabel(chosen),
    };
  }

  private hasActiveTransientSpinner(): boolean {
    const spinners = document.querySelectorAll(
      '[aria-busy="true"], .ant-spin-spinning, .spinner-border, .el-loading-mask, .loading-spinner, [data-loading="true"]'
    );
    for (let i = 0; i < spinners.length; i++) {
      const el = spinners[i];
      if (el === document.body || el === document.documentElement) {
        if (el.getAttribute('aria-busy') === 'true') return true;
        continue;
      }
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 6 && r.height >= 6) return true;
    }
    return false;
  }

  /**
   * Waits for N consecutive requestAnimationFrame ticks + DOM mutation quiet window + transient spinner exit.
   */
  public async waitDomQuiet(quietWindowMs = 34, maxWaitMs = 600): Promise<{ waitedMs: number; mutationSeq: number }> {
    const start = performance.now();
    const spinnerCapMs = Math.max(maxWaitMs, 950);
    return new Promise((resolve) => {
      const check = () => {
        const now = performance.now();
        const elapsed = now - start;
        const sinceLastMut = now - this.lastMutationTs;
        const spinnerActive = elapsed < spinnerCapMs && this.hasActiveTransientSpinner();

        if ((!spinnerActive && sinceLastMut >= quietWindowMs) || elapsed >= spinnerCapMs) {
          // Ensure at least one layout paint frame settles
          requestAnimationFrame(() => {
            resolve({
              waitedMs: Math.round(performance.now() - start),
              mutationSeq: this.mutationSeq,
            });
          });
          return;
        }
        setTimeout(check, 14);
      };
      requestAnimationFrame(check);
    });
  }

  private hudFadeTimer?: number;
  private focusRingTimer?: number;
  private hudMoveAnimId?: number;
  private lastHudPos?: { x: number; y: number };

  /**
   * Resolves the visual bounding box of the actual fillable input/select control
   * (e.g. forwarding from <label for="..."> to its associated <input>) so the mouse
   * pointer visibly glides into and clicks the input field itself!
   */
  public resolveFillTargetBox(
    bpId: number
  ): { x: number; y: number; rect: { x: number; y: number; width: number; height: number }; isNativeSelect: boolean } | null {
    let el = this.getElementById(bpId);
    if (!el) return null;
    if (isLabelEl(el) && el.control) {
      el = el.control;
    } else if (
      !isInputEl(el) &&
      !isTextAreaEl(el) &&
      !isSelectEl(el) &&
      !(el as HTMLElement).isContentEditable
    ) {
      const nested = el.querySelector('input:not([type="hidden"]), textarea, select');
      if (nested) el = nested;
    }
    const r = el.getBoundingClientRect();
    const ownerDoc = el.ownerDocument || document;
    const frameOffset = ownerDoc !== document ? computeTopFrameOffset(ownerDoc) : { x: 0, y: 0 };
    const rect = {
      x: Math.round((r.left + frameOffset.x) * 10) / 10,
      y: Math.round((r.top + frameOffset.y) * 10) / 10,
      width: Math.round(r.width * 10) / 10,
      height: Math.round(r.height * 10) / 10,
    };
    const isTextLike = isInputEl(el) || isTextAreaEl(el) || (el as HTMLElement).isContentEditable;
    // Humans click slightly left-of-center inside text inputs, and center on selects/buttons
    const clickX = isTextLike
      ? rect.x + Math.min(42, Math.max(14, rect.width * 0.28))
      : rect.x + rect.width / 2;
    const clickY = rect.y + rect.height / 2;
    return {
      x: Math.round(clickX),
      y: Math.round(clickY),
      rect,
      isNativeSelect: isSelectEl(el),
    };
  }

  private ensureHudRoot(): HTMLElement {
    let root = document.getElementById(HUD_ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = HUD_ROOT_ID;
      root.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:2147483646;overflow:hidden;visibility:visible;font-family:system-ui,-apple-system,sans-serif;transition:opacity 240ms ease;';
      const styleTag = document.createElement('style');
      styleTag.textContent = `
        @keyframes __bp_ripple_anim {
          0% { transform: translate(-50%, -50%) scale(0.3); opacity: 0.9; }
          100% { transform: translate(-50%, -50%) scale(2.35); opacity: 0; }
        }
        @keyframes __bp_trail_fade {
          0% { transform: translate(-50%, -50%) scale(1); opacity: 0.42; }
          100% { transform: translate(-50%, -50%) scale(0.25); opacity: 0; }
        }
      `;
      root.appendChild(styleTag);

      const cursor = document.createElement('div');
      cursor.id = '__bp_hud_cursor__';
      cursor.style.cssText =
        'position:fixed;left:0;top:0;width:28px;height:28px;margin:-2px 0 0 -2px;will-change:transform;z-index:6;';

      const cursorInner = document.createElement('div');
      cursorInner.id = '__bp_hud_cursor_inner__';
      cursorInner.style.cssText =
        'width:28px;height:28px;transform-origin:3px 2px;transition:transform 85ms ease-out;';
      cursorInner.innerHTML = `<svg width="28" height="28" viewBox="0 0 26 26" fill="none" xmlns="http://www.w3.org/2000/svg" style="filter:drop-shadow(0 2px 5px rgba(15,23,42,0.38));"><path d="M2.4 2.1L9.6 21.8C9.95 22.7 11.2 22.75 11.62 21.88L14.55 15.85L20.68 13.02C21.55 12.62 21.52 11.37 20.63 11.01L2.4 2.1Z" fill="#1e293b" stroke="#ffffff" stroke-width="1.9" stroke-linejoin="round"/></svg>`;
      cursor.appendChild(cursorInner);
      root.appendChild(cursor);

      const focusRing = document.createElement('div');
      focusRing.id = '__bp_hud_focus_ring__';
      focusRing.style.cssText =
        'position:fixed;display:none;border:1.5px solid rgba(59,130,246,0.55);border-radius:4px;background:transparent;transition:opacity 150ms ease;z-index:2;';
      root.appendChild(focusRing);

      const pill = document.createElement('div');
      pill.id = '__bp_hud_pill__';
      pill.style.cssText =
        'position:fixed;right:14px;bottom:14px;padding:6px 13px;border-radius:999px;background:rgba(15,23,42,0.85);color:#f8fafc;font-size:12px;font-weight:500;letter-spacing:0.1px;box-shadow:0 4px 12px rgba(0,0,0,0.25);backdrop-filter:blur(6px);z-index:5;';
      root.appendChild(pill);

      (document.body ?? document.documentElement)?.appendChild(root);
    }
    root.style.visibility = 'visible';
    root.style.opacity = '1';
    if (this.hudFadeTimer) clearTimeout(this.hudFadeTimer);
    this.hudFadeTimer = window.setTimeout(() => {
      const r = document.getElementById(HUD_ROOT_ID);
      if (r) r.style.opacity = '0.4';
      const fr = document.getElementById('__bp_hud_focus_ring__');
      if (fr) fr.style.opacity = '0';
    }, 3200);
    return root;
  }

  /**
   * 60fps/120fps requestAnimationFrame Quadratic-Bezier Human Hand Trajectory Animator:
   * Moves the SVG pointer smoothly along a slight natural forearm arc from (fromX, fromY)
   * to (toX, toY) with minimum-jerk ease-in-out velocity and a subtle fading motion trail,
   * completely eliminating CSS transition skips and sudden cursor jumps!
   */
  public animateCursorTrajectory(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number,
    stepLabel: string,
    _targetBox?: { x: number; y: number; width: number; height: number }
  ): Promise<void> {
    const root = this.ensureHudRoot();
    const cursor = document.getElementById('__bp_hud_cursor__');
    const focusRing = document.getElementById('__bp_hud_focus_ring__');
    if (focusRing) {
      focusRing.style.opacity = '0';
      focusRing.style.display = 'none';
    }
    const pill = document.getElementById('__bp_hud_pill__');
    if (pill && stepLabel) {
      pill.textContent = `Browser-Pilot · ${stepLabel}`;
    }

    const startX = this.lastHudPos?.x ?? fromX;
    const startY = this.lastHudPos?.y ?? fromY;
    const dx = toX - startX;
    const dy = toY - startY;
    const dist = Math.hypot(dx, dy);

    if (!cursor || durationMs <= 0 || dist < 3) {
      if (cursor) {
        cursor.style.transition = 'none';
        cursor.style.transform = `translate3d(${Math.round(toX)}px, ${Math.round(toY)}px, 0)`;
      }
      this.lastHudPos = { x: toX, y: toY };
      return Promise.resolve();
    }

    if (this.hudMoveAnimId) {
      cancelAnimationFrame(this.hudMoveAnimId);
      this.hudMoveAnimId = undefined;
    }

    // Gentle perpendicular control point simulating natural human wrist/forearm arc
    const arcMag = Math.min(42, dist * 0.09);
    const arcDir = startX <= toX ? -1 : 1;
    const normX = dist > 0 ? -dy / dist : 0;
    const normY = dist > 0 ? dx / dist : 0;
    const ctrlX = (startX + toX) / 2 + normX * arcMag * arcDir;
    const ctrlY = (startY + toY) / 2 + normY * arcMag * arcDir;

    cursor.style.transition = 'none';
    cursor.style.transform = `translate3d(${startX.toFixed(1)}px, ${startY.toFixed(1)}px, 0)`;

    const tStart = performance.now();
    let lastTrailTs = 0;

    return new Promise<void>((resolve) => {
      const step = (now: number) => {
        const rawT = Math.min(1, (now - tStart) / durationMs);
        // Smooth minimum-jerk ease-in-out cubic: gentle start, smooth cruise, soft precision landing
        const ease =
          rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

        const inv = 1 - ease;
        const curX = inv * inv * startX + 2 * inv * ease * ctrlX + ease * ease * toX;
        const curY = inv * inv * startY + 2 * inv * ease * ctrlY + ease * ease * toY;

        cursor.style.transform = `translate3d(${curX.toFixed(1)}px, ${curY.toFixed(1)}px, 0)`;
        this.lastHudPos = { x: curX, y: curY };

        // Subtle fading comet trail dots while cruising across larger distances
        if (dist > 48 && rawT > 0.08 && rawT < 0.9 && now - lastTrailTs >= 26) {
          lastTrailTs = now;
          const dot = document.createElement('div');
          dot.style.cssText = `position:fixed;left:${Math.round(curX)}px;top:${Math.round(curY)}px;width:6px;height:6px;border-radius:50%;background:rgba(59,130,246,0.55);animation:__bp_trail_fade 240ms ease-out forwards;z-index:4;`;
          root.appendChild(dot);
          setTimeout(() => dot.remove(), 250);
        }

        if (rawT < 1) {
          this.hudMoveAnimId = requestAnimationFrame(step);
        } else {
          this.hudMoveAnimId = undefined;
          this.lastHudPos = { x: toX, y: toY };
          resolve();
        }
      };

      this.hudMoveAnimId = requestAnimationFrame(step);
    });
  }

  /**
   * Renders click-press dip, soft blue click ripple, focus ring, and step status pill.
   */
  public showActionHud(
    x: number,
    y: number,
    stepLabel: string,
    targetBox?: { x: number; y: number; width: number; height: number },
    phase: 'move' | 'click' | 'type' = 'click',
    _glideMs = 210
  ): void {
    const root = this.ensureHudRoot();
    const cursor = document.getElementById('__bp_hud_cursor__');
    const cursorInner = document.getElementById('__bp_hud_cursor_inner__');

    if (cursor && x > 0 && y > 0) {
      cursor.style.transition = 'none';
      cursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      this.lastHudPos = { x, y };

      if (phase === 'click') {
        if (cursorInner) {
          cursorInner.style.transform = 'scale(0.82)';
          setTimeout(() => {
            cursorInner.style.transform = 'scale(1)';
          }, 110);
        }
        const ripple = document.createElement('div');
        ripple.style.cssText = `position:fixed;left:${Math.round(x)}px;top:${Math.round(y)}px;width:24px;height:24px;border-radius:50%;border:2px solid rgba(37,99,235,0.78);background:rgba(59,130,246,0.16);animation:__bp_ripple_anim 420ms ease-out forwards;z-index:4;`;
        root.appendChild(ripple);
        setTimeout(() => ripple.remove(), 440);
      }
    }

    const focusRing = document.getElementById('__bp_hud_focus_ring__');
    if (focusRing) {
      if (this.focusRingTimer) clearTimeout(this.focusRingTimer);
      if (targetBox && targetBox.width > 0 && targetBox.height > 0 && phase === 'click') {
        focusRing.style.left = `${targetBox.x - 1}px`;
        focusRing.style.top = `${targetBox.y - 1}px`;
        focusRing.style.width = `${targetBox.width + 2}px`;
        focusRing.style.height = `${targetBox.height + 2}px`;
        focusRing.style.display = 'block';
        focusRing.style.opacity = '0.85';
        // Auto-dismiss highlight box within 180ms so closed popups/dropdowns never leave lingering boxes!
        this.focusRingTimer = window.setTimeout(() => {
          focusRing.style.opacity = '0';
          window.setTimeout(() => {
            if (focusRing.style.opacity === '0') focusRing.style.display = 'none';
          }, 160);
        }, 180);
      } else {
        focusRing.style.opacity = '0';
        focusRing.style.display = 'none';
      }
    }

    const pill = document.getElementById('__bp_hud_pill__');
    if (pill && stepLabel) {
      pill.textContent = `Browser-Pilot · ${stepLabel}`;
    }
  }

  public setHudVisibility(visible: boolean): void {
    const r = document.getElementById(HUD_ROOT_ID);
    if (r) r.style.visibility = visible ? 'visible' : 'hidden';
  }

  /**
   * Renders collision-avoiding Set-of-Mark [eN] visual badges for multimodal grounding.
   */
  public renderSomOverlay(
    items: Array<{ ref: string; x: number; y: number; width: number; height: number }>
  ): void {
    this.clearSomOverlay();
    const container = document.createElement('div');
    container.id = SOM_ROOT_ID;
    container.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;font-family:Consolas,monospace;';

    const placedBadges: Array<{ x: number; y: number; w: number; h: number }> = [];
    const palette = ['#e11d48', '#2563eb', '#059669', '#d97706', '#7c3aed', '#0891b2'];

    items.forEach((item, idx) => {
      const color = palette[idx % palette.length];
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;left:${item.x}px;top:${item.y}px;width:${item.width}px;height:${item.height}px;border:2px solid ${color};border-radius:3px;box-sizing:border-box;background:${color}12;`;
      container.appendChild(box);

      const badgeW = item.ref.length * 8 + 10;
      const badgeH = 18;
      let bx = Math.max(0, item.x);
      let by = item.y >= badgeH + 2 ? item.y - badgeH : item.y + 2;

      // Greedy collision shift if overlapping previous badge
      for (let attempt = 0; attempt < 4; attempt++) {
        const collides = placedBadges.some(
          (p) => Math.abs(p.x - bx) < (p.w + badgeW) / 2 && Math.abs(p.y - by) < badgeH
        );
        if (!collides) break;
        bx = Math.min((window.innerWidth || 1440) - badgeW, bx + badgeW + 3);
      }
      placedBadges.push({ x: bx, y: by, w: badgeW, h: badgeH });

      const badge = document.createElement('div');
      badge.textContent = item.ref;
      badge.style.cssText = `position:fixed;left:${bx}px;top:${by}px;height:${badgeH}px;line-height:${badgeH}px;padding:0 4px;background:${color};color:#fff;font-size:11px;font-weight:700;border-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,0.35);white-space:nowrap;`;
      container.appendChild(badge);
    });

    (document.body ?? document.documentElement).appendChild(container);
  }

  public clearSomOverlay(): void {
    document.getElementById(SOM_ROOT_ID)?.remove();
  }
}

function ownerIsIframeBody(el: Element): boolean {
  return el.tagName === 'BODY' && window.parent !== window;
}

if (typeof window !== 'undefined' && window.__bp?.runtimeVersion !== BP_RUNTIME_VERSION) {
  document.getElementById(HUD_ROOT_ID)?.remove();
  window.__bp = new BrowserPilotInPageRuntime();
}
