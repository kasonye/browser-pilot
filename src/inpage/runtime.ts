/**
 * Browser-Pilot In-Page Micro-Kernel (__bp) — Modular v1.0 Architecture.
 * Pre-injected into every frame via Page.addScriptToEvaluateOnNewDocument.
 * Zero external dependencies. Runs natively in Blink/V8 and Gecko/SpiderMonkey.
 */

import { BP_VERSION } from '../protocol/version.js';
import {
  computeFramePath,
  computeTopFrameOffset,
  deepActiveElement,
  deepQueryByBpId,
  getShadowRoot,
  isInputEl,
  isOptionEl,
  isSelectEl,
  isTextAreaEl,
} from './dom-utils.js';
import {
  extractAccessibleName,
  extractFormErrorMessage,
  inferDefaultRole,
  inspectDelegatedRowTriggers,
  inspectFrameworkBinding,
} from './framework-probe.js';
import { computeHitTestAndOcclusion } from './hit-test.js';
import { installWindowHooks } from './hooks.js';
import { HudController } from './hud.js';
import {
  dispatchFileDrop,
  dispatchHtml5DragDrop,
  resolveFillTargetBox,
  syncValue,
  syncValueHumanized,
} from './input-sync.js';
import { findPortalOption, findPortalSearchInput } from './portal.js';
import { hasVisibleText, scrollElementIntoSafeView, scrollToFind } from './scroll.js';
import { detectUiAnomalies } from './smells.js';
import {
  ARIA_INTERACTIVE_ROLES,
  HUD_ROOT_ID,
  NATIVE_INTERACTIVE_TAGS,
  SEMANTIC_LANDMARK_ROLES,
  SOM_ROOT_ID,
  type InPageScanOptions,
  type InPageScanPayload,
  type RawProbedNode,
  type RawUiAnomaly,
  type SyncValueResult,
} from './types.js';

export type { InPageScanOptions, InPageScanPayload, RawProbedNode, RawUiAnomaly, SyncValueResult };

const BP_RUNTIME_VERSION = BP_VERSION;

if (typeof window !== 'undefined') {
  installWindowHooks(window);
}

class BrowserPilotInPageRuntime {
  public readonly runtimeVersion = BP_RUNTIME_VERSION;
  private nextId = 1;
  private readonly elToId = new WeakMap<Element, number>();
  private readonly idToEl = new Map<number, WeakRef<Element>>();
  private deferAttrStamps: Array<[Element, number]> | null = null;
  private readonly observedMutationRoots = new WeakSet<Node>();
  private readonly hud = new HudController();

  public mutationSeq = 0;
  public lastMutationTs = performance.now();
  public clsScore = 0;
  public longTaskCount = 0;
  public maxLongTaskMs = 0;
  public lcpMs?: number;
  public inpMs?: number;
  public ttfbMs?: number;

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
            if (entry.duration >= 50) {
              this.longTaskCount++;
              if (entry.duration > this.maxLongTaskMs) {
                this.maxLongTaskMs = Math.round(entry.duration);
              }
            }
          }
        });
        ltObs.observe({ type: 'longtask', buffered: true });
      }
      if (supported.includes('largest-contentful-paint')) {
        const lcpObs = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          const last = entries[entries.length - 1];
          if (last && typeof last.startTime === 'number') {
            this.lcpMs = Math.round(last.startTime);
          }
        });
        lcpObs.observe({ type: 'largest-contentful-paint', buffered: true });
      }
      if (supported.includes('event')) {
        const inpObs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as any[]) {
            if (typeof entry.duration === 'number' && entry.interactionId) {
              if (this.inpMs === undefined || entry.duration > this.inpMs) {
                this.inpMs = Math.round(entry.duration);
              }
            }
          }
        });
        inpObs.observe({ type: 'event', buffered: true, durationThreshold: 16 } as any);
      }
      if (typeof performance.getEntriesByType === 'function') {
        const navs = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
        if (navs[0] && navs[0].responseStart > 0) {
          this.ttfbMs = Math.round(navs[0].responseStart);
        }
      }
    } catch {
      // Ignore unsupported PerformanceObserver entry types
    }
  }

  /**
   * Attaches a MutationObserver to ANY light DOM document, Open/Closed ShadowRoot, or same-origin iframe
   * document so local mutations inside Web Components or iframes ALWAYS increment `mutationSeq`
   * (preventing spurious NO_EFFECT auto-retries!).
   */
  public observeMutationRoot(targetRoot: Node | null | undefined): void {
    if (!targetRoot || typeof MutationObserver === 'undefined') return;
    if (this.observedMutationRoots.has(targetRoot)) return;
    this.observedMutationRoots.add(targetRoot);
    try {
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
      obs.observe(targetRoot, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    } catch {
      // Ignore detached or cross-origin nodes
    }
  }

  private installMutationTracker(): void {
    if (typeof MutationObserver === 'undefined') return;
    const attach = () => {
      const root = document.documentElement;
      if (!root) {
        setTimeout(attach, 10);
        return;
      }
      this.observeMutationRoot(root);
    };
    attach();
  }

  public getOrAssignId = (el: Element): number => {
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
  };

  public getElementById = (bpId: number): Element | null => {
    const ref = this.idToEl.get(bpId);
    const el = ref?.deref() ?? null;
    if (el && el.isConnected) return el;
    const fallback = deepQueryByBpId(bpId, document);
    if (fallback) {
      this.idToEl.set(bpId, new WeakRef(fallback));
    }
    return fallback;
  };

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

  /**
   * Returns live top-viewport bounding boxes for a list of bpIds right before visual diff/crop.
   */
  public getLiveRects(bpIds: number[]): Array<{ x: number; y: number; width: number; height: number } | null> {
    return bpIds.map((id) => {
      const el = this.getElementById(id);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const ownerDoc = el.ownerDocument || document;
      const frameOffset = ownerDoc !== document ? computeTopFrameOffset(ownerDoc) : { x: 0, y: 0 };
      return {
        x: Math.round((r.left + frameOffset.x) * 10) / 10,
        y: Math.round((r.top + frameOffset.y) * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
      };
    });
  }

  public scan(optionsOrIncludeText: boolean | InPageScanOptions = true): InPageScanPayload {
    const scanOpts: InPageScanOptions =
      typeof optionsOrIncludeText === 'boolean'
        ? { includeNonInteractiveText: optionsOrIncludeText }
        : optionsOrIncludeText;
    const includeNonInteractiveText =
      scanOpts.interactiveOnly ? false : scanOpts.includeNonInteractiveText !== false;
    const viewportOnly = Boolean(scanOpts.viewportOnly);

    this.hud.clearSomOverlay();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
    const vh = window.innerHeight || document.documentElement.clientHeight || 900;

    let totalDomNodes = 0;
    const nodes: RawProbedNode[] = [];
    const singlePassSmells: RawUiAnomaly[] = [];
    let activeModalBpId: number | undefined;
    let focusedBpId: number | undefined;
    const activeEl = deepActiveElement(document);

    const visitRoot = (
      root: Document | ShadowRoot,
      ownerDoc: Document,
      frameOffset: { x: number; y: number },
      framePath: string[] | undefined,
      baseDepth: number,
      parentSemanticBpId?: number
    ) => {
      // Ensure every traversed ShadowRoot and same-origin iframe document is observed for mutations!
      if (root instanceof ShadowRoot) {
        this.observeMutationRoot(root);
      } else if (root !== document && root.documentElement) {
        this.observeMutationRoot(root.documentElement);
        if (root.defaultView) installWindowHooks(root.defaultView);
      }

      const startEl = root instanceof Document ? root.body ?? root.documentElement : root;
      if (!startEl) return;

      const seenIdsInRoot = new Set<string>();
      const reportedDupIds = new Set<string>();

      const walk = (el: Element, depth: number, currentParentBpId?: number) => {
        if (el.id === SOM_ROOT_ID || el.id === HUD_ROOT_ID) return;
        totalDomNodes++;

        const style = ownerDoc.defaultView?.getComputedStyle(el);
        if (style && style.display === 'none') return;

        const tag = el.tagName;
        const isHiddenVisibility = style?.visibility === 'hidden' || style?.opacity === '0';

        // Single-pass UI smell collection (eliminates redundant querySelectorAll('*')!)
        if (!isHiddenVisibility) {
          if (tag === 'IMG' && singlePassSmells.length < 10) {
            const img = el as HTMLImageElement;
            const rawSrc = img.getAttribute('src');
            if (rawSrc && !rawSrc.startsWith('data:') && img.complete && img.naturalWidth === 0) {
              const r = img.getBoundingClientRect();
              if (r.width >= 10 && r.height >= 10) {
                singlePassSmells.push({
                  kind: 'broken_image',
                  detail: `Broken <img> (naturalWidth=0) src="${rawSrc.slice(0, 80)}"`,
                  bpId: this.getOrAssignId(img),
                });
              }
            }
          }

          const elId = el.id?.trim();
          if (elId && !elId.startsWith('__bp_')) {
            if (seenIdsInRoot.has(elId) && !reportedDupIds.has(elId) && singlePassSmells.length < 10) {
              reportedDupIds.add(elId);
              singlePassSmells.push({
                kind: 'duplicate_id',
                detail: `Duplicate DOM id="${elId.slice(0, 40)}" breaks label/aria-controls bindings`,
                bpId: this.getOrAssignId(el),
              });
            } else {
              seenIdsInRoot.add(elId);
            }
          }
        }

        const inputType = tag === 'INPUT' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : undefined;
        const isFileInput = inputType === 'file';

        const explicitRole = el.getAttribute('role')?.trim().toLowerCase() || undefined;
        const inferredRole = explicitRole ?? inferDefaultRole(el, tag, inputType);
        const fw = inspectFrameworkBinding(el);
        const delegatedTriggers = inspectDelegatedRowTriggers(el, inferredRole);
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

        // Single-pass clipped label smell check on buttons/links
        if (
          !isHiddenVisibility &&
          (tag === 'BUTTON' || tag === 'A') &&
          style &&
          (style.overflowX === 'hidden' || style.overflowX === 'clip') &&
          el.clientWidth >= 24 &&
          el.scrollWidth > el.clientWidth + 8 &&
          singlePassSmells.length < 10
        ) {
          singlePassSmells.push({
            kind: 'truncated_label',
            detail: `Clipped label in <${tag.toLowerCase()}> (scrollWidth=${el.scrollWidth}px > clientWidth=${el.clientWidth}px)`,
            bpId: this.getOrAssignId(el),
          });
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
          (scanOpts.interactiveOnly
            ? interactive || isModal
            : interactive || isLandmark || isScrollContainer || (directText.length > 0 && rect.width > 0 && rect.height > 0));

        let nextParentBpId = currentParentBpId;

        if (shouldEmit && (rect.width > 0 || rect.height > 0 || isFileInput)) {
          const hit =
            isFileInput && (rect.width < 2 || rect.height < 2)
              ? { inViewport: true, occluded: false, safePoint: undefined }
              : computeHitTestAndOcclusion(el, rect, vw, vh, ownerDoc, frameOffset, this.getOrAssignId);

          if (!viewportOnly || hit.inViewport || isModal) {
            const bpId = this.getOrAssignId(el);
            if (isModal) {
              activeModalBpId = bpId;
            }
            const isFocused = el === activeEl || el === ownerDoc.activeElement;
            if (isFocused) {
              focusedBpId = bpId;
            }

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

            const name =
              interactive || isLandmark
                ? extractAccessibleName(el, fw.labelHint)
                : directText.slice(0, 140);

            const errorMessage = extractFormErrorMessage(el, Boolean(states.invalid));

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
              ...(framePath ? { framePath } : {}),
              explicitRole,
              inferredRole: !interactive && !isLandmark && directText ? 'text' : inferredRole,
              name,
              value,
              placeholder: el.getAttribute('placeholder') ?? undefined,
              description: el.getAttribute('aria-description') ?? undefined,
              ...(errorMessage ? { errorMessage } : {}),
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
        }

        // Pierce Open AND Closed Shadow DOM (via attachShadow preload hook!)
        const sr = getShadowRoot(el);
        if (sr) {
          this.observeMutationRoot(sr);
          for (let i = 0; i < sr.children.length; i++) {
            walk(sr.children[i], depth + 1, nextParentBpId);
          }
        }

        // Pierce Same-Origin Iframe seamlessly (e.g. TinyMCE rich text editor, nested iframes)
        if (tag === 'IFRAME') {
          try {
            const iframeEl = el as HTMLIFrameElement;
            const childDoc = iframeEl.contentDocument;
            if (childDoc) {
              const iframeRect = iframeEl.getBoundingClientRect();
              const childFramePath = computeFramePath(childDoc);
              visitRoot(
                childDoc,
                childDoc,
                {
                  x: frameOffset.x + iframeRect.left + iframeEl.clientLeft,
                  y: frameOffset.y + iframeRect.top + iframeEl.clientTop,
                },
                childFramePath,
                depth + 1,
                nextParentBpId
              );
            }
          } catch {
            // Cross-origin iframe is handled via CDP OOP-iframe session multiplexer
          }
        }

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
      visitRoot(document, document, { x: 0, y: 0 }, undefined, 0, undefined);
      uiAnomalies = detectUiAnomalies(nodes, vw, activeModalBpId, singlePassSmells);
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
        ...(this.lcpMs !== undefined ? { lcpMs: this.lcpMs } : {}),
        ...(this.inpMs !== undefined ? { inpMs: this.inpMs } : {}),
        ...(this.ttfbMs !== undefined ? { ttfbMs: this.ttfbMs } : {}),
      },
    };
  }

  public scrollElementIntoSafeView(bpId: number) {
    return scrollElementIntoSafeView(bpId, this.getElementById, this.getOrAssignId);
  }

  public hasVisibleText(needle: string): boolean {
    return hasVisibleText(needle);
  }

  public scrollToFind(query: string, containerBpId?: number, maxSteps = 60) {
    return scrollToFind(query, containerBpId, maxSteps, this.getElementById, this.getOrAssignId);
  }

  public syncValue(bpId: number, value: string): SyncValueResult {
    return syncValue(bpId, value, this.getElementById);
  }

  public syncValueHumanized(bpId: number, value: string, charDelayMs = 28): Promise<SyncValueResult> {
    return syncValueHumanized(bpId, value, charDelayMs, this.getElementById);
  }

  public resolveFillTargetBox(bpId: number) {
    return resolveFillTargetBox(bpId, this.getElementById);
  }

  public dispatchFileDrop(bpId: number, filesPayload: Array<{ name: string; mimeType: string; base64: string }>) {
    return dispatchFileDrop(bpId, filesPayload, this.getElementById);
  }

  public dispatchHtml5DragDrop(srcBpId: number, dstBpId: number) {
    return dispatchHtml5DragDrop(srcBpId, dstBpId, this.getElementById);
  }

  public findPortalSearchInput(triggerBpId?: number) {
    return findPortalSearchInput(triggerBpId, this.getElementById, this.getOrAssignId);
  }

  public findPortalOption(optionText: string, triggerBpId?: number) {
    return findPortalOption(optionText, triggerBpId, this.getElementById, this.getOrAssignId);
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

  public animateCursorTrajectory(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number,
    stepLabel: string,
    targetBox?: { x: number; y: number; width: number; height: number }
  ): Promise<void> {
    return this.hud.animateCursorTrajectory(fromX, fromY, toX, toY, durationMs, stepLabel, targetBox);
  }

  public showActionHud(
    x: number,
    y: number,
    stepLabel: string,
    targetBox?: { x: number; y: number; width: number; height: number },
    phase: 'move' | 'click' | 'type' = 'click',
    glideMs = 210
  ): void {
    this.hud.showActionHud(x, y, stepLabel, targetBox, phase, glideMs);
  }

  public setHudVisibility(visible: boolean): void {
    this.hud.setHudVisibility(visible);
  }

  public renderSomOverlay(items: Array<{ ref: string; x: number; y: number; width: number; height: number }>): void {
    this.hud.renderSomOverlay(items);
  }

  public clearSomOverlay(): void {
    this.hud.clearSomOverlay();
  }
}

if (typeof window !== 'undefined' && window.__bp?.runtimeVersion !== BP_RUNTIME_VERSION) {
  document.getElementById(HUD_ROOT_ID)?.remove();
  window.__bp = new BrowserPilotInPageRuntime();
}
