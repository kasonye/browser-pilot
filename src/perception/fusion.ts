import fs from 'node:fs';
import path from 'node:path';
import type { CdpMultiplexer, CdpSession } from '../cdp/multiplexer.js';
import { INPAGE_BUNDLE_SOURCE } from '../inpage/generated-bundle.js';
import type { InPageScanPayload, RawProbedNode } from '../inpage/runtime.js';
import type { ActionTargetQuery } from '../protocol/ipc.js';
import type {
  ActionTrigger,
  Rect,
  SemanticNode,
  SnapshotOptions,
  SnapshotResult,
} from '../protocol/snapshot.js';
import { BP_VERSION } from '../protocol/version.js';
import { computeSnapshotDelta, formatSnapshotText } from './differ.js';
import { cropPngBuffer } from './visual-diff.js';

interface CdpDomSnapshotNode {
  backendNodeId: number;
  frameId: string;
}

export interface NodeFingerprint {
  role: string;
  name: string;
  tag: string;
  placeholder?: string;
  ordinal: number;
}

export interface InternalNodeBinding {
  ref: string;
  bpId: number;
  cdpSessionId?: string;
  /** Execution context ID when targeting a same-process cross-origin or sandboxed iframe */
  contextId?: number;
  /** Owner frameId in parent page when targeting a same-process cross-origin or sandboxed iframe */
  crossOriginFrameId?: string;
  frameId: string;
  backendNodeId: number;
  node: SemanticNode;
  fingerprint: NodeFingerprint;
}

/**
 * 4-Way CDP Perception Fusion Engine:
 * Combines in-page framework/6-point Blink hit-test probe + CDP DOMSnapshot (backendNodeId + frame mapping)
 * + CDP Accessibility.getFullAXTree + C++ DOMDebugger.getEventListeners + Set-of-Mark/Clean visual grounding.
 */
export class PerceptionEngine {
  private nextRefCounter = 1;
  /** Stable ref mapping across re-scans keyed by `${sessionKey}:${bpId}` */
  private readonly bpKeyToRef = new Map<string, string>();
  private readonly refToBinding = new Map<string, InternalNodeBinding>();
  /** Persistent fingerprint history enabling Semantic Ref Self-Healing across React unmount/remount */
  private readonly refFingerprints = new Map<string, NodeFingerprint>();
  /** Cache of C++ listener triggers per ref so intermediate lightweight batch scans never drop known triggers */
  private readonly knownCdpTriggersByRef = new Map<string, ActionTrigger[]>();
  private lastUrl = '';
  private lastNodes: SemanticNode[] = [];

  resetNavigationState(): void {
    this.lastNodes = [];
  }

  getBinding(ref: string): InternalNodeBinding | undefined {
    return this.refToBinding.get(ref);
  }

  getLastNodes(): SemanticNode[] {
    return this.lastNodes;
  }

  /**
   * Resolves a semantic target query (e.g. { role: "button", name: "Confirm" }) against the latest snapshot.
   * Enables Guarded Micro-Batches to interact with elements that mount dynamically mid-batch!
   */
  resolveSemanticTarget(query: ActionTargetQuery): InternalNodeBinding | undefined {
    const candidates: InternalNodeBinding[] = [];
    const roleQ = query.role?.trim().toLowerCase();
    const tagQ = query.tag?.trim().toLowerCase();
    const nameQ = query.name?.trim().toLowerCase();
    const textQ = query.text?.trim().toLowerCase();
    const placeholderQ = query.placeholder?.trim().toLowerCase();
    const testIdQ = query.testId?.trim();

    for (const binding of this.refToBinding.values()) {
      const n = binding.node;
      if (n.occluded) continue;
      if (testIdQ && n.testId !== testIdQ) continue;
      if (roleQ && n.role.toLowerCase() !== roleQ) continue;
      if (tagQ && n.tag.toLowerCase() !== tagQ) continue;
      if (placeholderQ && !(n.placeholder ?? '').toLowerCase().includes(placeholderQ)) continue;
      if (nameQ && !n.name.toLowerCase().includes(nameQ)) continue;
      if (textQ && !n.name.toLowerCase().includes(textQ) && !(n.value ?? '').toLowerCase().includes(textQ)) continue;
      candidates.push(binding);
    }

    if (candidates.length === 0) return undefined;

    // Prefer exact name match over substring match before applying nth
    const exact = nameQ
      ? candidates.filter((c) => c.node.name.trim().toLowerCase() === nameQ)
      : [];
    const pool = exact.length > 0 ? exact : candidates;
    const idx = Math.max(0, query.nth ?? 0);
    return pool[idx] ?? pool[0];
  }

  async ensureInPageRuntime(pageSession: CdpSession, contextId?: number): Promise<void> {
    if (!INPAGE_BUNDLE_SOURCE) return;
    const ctxParam = contextId !== undefined ? { contextId } : {};
    const check = await pageSession
      .send<{ result?: { value?: boolean } }>('Runtime.evaluate', {
        expression: `window.__bp?.runtimeVersion === ${JSON.stringify(BP_VERSION)}`,
        returnByValue: true,
        ...ctxParam,
      })
      .catch(() => ({ result: { value: false } }));

    if (!check.result?.value) {
      await pageSession.send('Runtime.evaluate', {
        expression: INPAGE_BUNDLE_SOURCE,
        awaitPromise: false,
        ...ctxParam,
      });
    }
  }

  /**
   * Executes parallel 4-way CDP perception scan across the active page and any OOP iframes.
   */
  async captureSnapshot(
    mux: CdpMultiplexer,
    pageSession: CdpSession,
    options: SnapshotOptions = {}
  ): Promise<SnapshotResult> {
    const startTime = performance.now();

    // Optional virtual-scroll find: scroll container until target keyword mounts into DOM
    if (options.scrollToFind) {
      await this.ensureInPageRuntime(pageSession);
      const scopeBinding = options.scopeRef ? this.getBinding(options.scopeRef) : undefined;
      await pageSession
        .send('Runtime.evaluate', {
          expression: `window.__bp.scrollToFind(${JSON.stringify(options.scrollToFind)}, ${
            scopeBinding ? scopeBinding.bpId : 'undefined'
          }, ${options.scrollMaxSteps ?? 60})`,
          awaitPromise: true,
          returnByValue: true,
        })
        .catch(() => null);
      if (!options.find) {
        options = { ...options, find: options.scrollToFind };
      }
    }

    // Step 1: Single-RPC fast-path In-Page Framework & 6-Point Hit-Test Probe (auto-injects bundle only if absent/stale)
    const inpageScanArg = JSON.stringify({
      includeNonInteractiveText: options.includeNonInteractiveText !== false,
      interactiveOnly: Boolean(options.interactiveOnly),
      viewportOnly: Boolean(options.viewportOnly),
    });
    const fastScanExpr = `window.__bp?.runtimeVersion === ${JSON.stringify(BP_VERSION)} ? window.__bp.scan(${inpageScanArg}) : null`;
    let probeEval = await pageSession.send<{ result?: { value?: InPageScanPayload | null } }>(
      'Runtime.evaluate',
      {
        expression: fastScanExpr,
        returnByValue: true,
      }
    );
    if (!probeEval.result?.value) {
      await this.ensureInPageRuntime(pageSession);
      probeEval = await pageSession.send<{ result?: { value?: InPageScanPayload | null } }>(
        'Runtime.evaluate',
        {
          expression: `window.__bp.scan(${inpageScanArg})`,
          returnByValue: true,
        }
      );
    }

    const probeData: InPageScanPayload = probeEval.result?.value ?? {
      url: pageSession.targetInfo?.url ?? 'about:blank',
      title: pageSession.targetInfo?.title ?? '',
      viewport: { width: 1440, height: 900 },
      totalDomNodes: 0,
      mutationSeq: 0,
      lastMutationTs: 0,
      nodes: [],
      uiAnomalies: [],
      perfMetrics: { cls: 0, longTaskCount: 0, maxLongTaskMs: 0 },
    };

    // Prune ref maps across cross-origin navigations or ultra-long 4,000+ element sessions
    if (this.lastUrl && this.bpKeyToRef.size > 4000) {
      this.bpKeyToRef.clear();
      this.refFingerprints.clear();
      this.knownCdpTriggersByRef.clear();
    } else if (this.lastUrl) {
      try {
        if (new URL(probeData.url).origin !== new URL(this.lastUrl).origin) {
          this.bpKeyToRef.clear();
          this.refFingerprints.clear();
          this.knownCdpTriggersByRef.clear();
        }
      } catch {
        // ignore non-standard URLs like about:blank
      }
    }

    // Step 2: Parallel CDP DOMSnapshot, AXTree, C++ listeners AND cross-origin remote iframe scans!
    // Overlapping remote iframe scans with DOMSnapshot/AXTree cuts cross-origin scan overhead to ~0ms.
    const remoteOutNodes: SemanticNode[] = [];
    const remoteOutBindings: InternalNodeBinding[] = [];
    const oopFrameSessions = mux.getChildFrameSessions(pageSession.sessionId);
    const scannedOopFrameIds = new Set<string>(
      oopFrameSessions.map((cs) => cs.targetInfo?.targetId).filter((id): id is string => Boolean(id))
    );

    const scanRemoteFramesTask = async (): Promise<void> => {
      const tasks: Array<Promise<void>> = oopFrameSessions.map((childSession) =>
        this.scanOopChildFrame(pageSession, childSession, remoteOutNodes, remoteOutBindings, inpageScanArg)
      );
      if (!mux.isBiDi) {
        tasks.push(
          pageSession
            .send<{ frameTree?: any }>('Page.getFrameTree', undefined, 2000)
            .catch(() => null)
            .then((ft) => {
              if (ft?.frameTree) {
                return this.scanSameProcessCrossOriginFrames(
                  pageSession,
                  ft.frameTree,
                  scannedOopFrameIds,
                  remoteOutNodes,
                  remoteOutBindings,
                  inpageScanArg
                );
              }
            })
        );
      }
      if (tasks.length > 0) await Promise.all(tasks);
    };

    const [domSnapRes, axTreeRes, cdpListenersMap] = mux.isBiDi
      ? await Promise.all([
          Promise.resolve(null),
          Promise.resolve({ nodes: [] }),
          Promise.resolve(new Map<number, Set<ActionTrigger>>()),
          scanRemoteFramesTask(),
        ])
      : options.lightweight
        ? await Promise.all([
            pageSession
              .send<any>('DOMSnapshot.captureSnapshot', {
                computedStyles: [],
                includePaintOrder: false,
                includeDOMRects: false,
              })
              .catch(() => null),
            Promise.resolve({ nodes: [] }),
            Promise.resolve(new Map<number, Set<ActionTrigger>>()),
            scanRemoteFramesTask(),
          ])
        : await Promise.all([
            pageSession
              .send<any>('DOMSnapshot.captureSnapshot', {
                computedStyles: [],
                includePaintOrder: false,
                includeDOMRects: false,
              })
              .catch(() => null),
            pageSession.send<{ nodes?: any[] }>('Accessibility.getFullAXTree').catch(() => ({ nodes: [] })),
            this.collectCdpSubtreeListeners(pageSession),
            scanRemoteFramesTask(),
          ]);

    // Map data-bp-id -> { backendNodeId, frameId } & propagate TBODY/TABLE delegated dblclick!
    const bpIdToCdp = new Map<number, CdpDomSnapshotNode>();
    const delegatedRowBackendIds = new Map<number, Set<ActionTrigger>>();
    if (domSnapRes && Array.isArray(domSnapRes.documents) && Array.isArray(domSnapRes.strings)) {
      const strs: string[] = domSnapRes.strings;
      const rootAppIds = new Set(['root', 'app', '__next', '__nuxt']);

      for (const doc of domSnapRes.documents) {
        const frameId = strs[doc.frameId] ?? 'main';
        const backendIds: number[] = doc.nodes?.backendNodeId ?? [];
        const nodeNames: number[] = doc.nodes?.nodeName ?? [];
        const parentIndices: number[] = doc.nodes?.parentIndex ?? [];
        const attrsList: number[][] = doc.nodes?.attributes ?? [];

        // Remove synthetic root-level framework delegation (BODY/HTML/#root/#app) from cdpListenersMap
        for (let idx = 0; idx < backendIds.length; idx++) {
          const bId = backendIds[idx];
          if (!bId || !cdpListenersMap.has(bId)) continue;
          const nName = (strs[nodeNames[idx]] ?? '').toUpperCase();
          if (nName === 'BODY' || nName === 'HTML' || nName === '#DOCUMENT') {
            cdpListenersMap.delete(bId);
            continue;
          }
          const fa = attrsList[idx] ?? [];
          for (let a = 0; a < fa.length; a += 2) {
            if (strs[fa[a]] === 'id' && rootAppIds.has((strs[fa[a + 1]] ?? '').toLowerCase())) {
              cdpListenersMap.delete(bId);
              break;
            }
          }
        }

        // Propagate TBODY / TABLE / UL / OL delegated dblclick/rightclick down to child TR / LI nodes
        for (let idx = 0; idx < backendIds.length; idx++) {
          const nName = (strs[nodeNames[idx]] ?? '').toUpperCase();
          if (nName !== 'TR' && nName !== 'LI') continue;
          const rowBackendId = backendIds[idx];
          if (!rowBackendId) continue;

          let pIdx = parentIndices[idx];
          for (let hop = 0; hop < 3 && typeof pIdx === 'number' && pIdx >= 0; hop++) {
            const pName = (strs[nodeNames[pIdx]] ?? '').toUpperCase();
            if (pName === 'BODY' || pName === 'HTML') break;
            if (pName === 'TBODY' || pName === 'TABLE' || pName === 'UL' || pName === 'OL') {
              const pTriggers = cdpListenersMap.get(backendIds[pIdx]);
              if (pTriggers && (pTriggers.has('dblclick') || pTriggers.has('rightclick'))) {
                let set = delegatedRowBackendIds.get(rowBackendId);
                if (!set) {
                  set = new Set<ActionTrigger>();
                  delegatedRowBackendIds.set(rowBackendId, set);
                }
                if (pTriggers.has('dblclick')) set.add('dblclick');
                if (pTriggers.has('rightclick')) set.add('rightclick');
              }
            }
            pIdx = parentIndices[pIdx];
          }
        }

        for (let nodeIdx = 0; nodeIdx < attrsList.length; nodeIdx++) {
          const flatAttrs = attrsList[nodeIdx];
          if (!flatAttrs || flatAttrs.length === 0) continue;
          for (let a = 0; a < flatAttrs.length; a += 2) {
            if (strs[flatAttrs[a]] === 'data-bp-id') {
              const bpIdNum = Number(strs[flatAttrs[a + 1]]);
              if (bpIdNum > 0) {
                bpIdToCdp.set(bpIdNum, {
                  backendNodeId: backendIds[nodeIdx] ?? 0,
                  frameId,
                });
              }
              break;
            }
          }
        }
      }
    }

    // Map backendNodeId -> AXNode semantic enrichment
    const backendIdToAx = new Map<
      number,
      { role?: string; name?: string; description?: string; value?: string; properties?: Record<string, any> }
    >();
    if (Array.isArray(axTreeRes?.nodes)) {
      for (const ax of axTreeRes.nodes) {
        if (!ax.backendDOMNodeId || ax.ignored) continue;
        const props: Record<string, any> = {};
        if (Array.isArray(ax.properties)) {
          for (const p of ax.properties) {
            if (p?.name && p?.value !== undefined) {
              props[p.name] = p.value.value;
            }
          }
        }
        backendIdToAx.set(ax.backendDOMNodeId, {
          role: ax.role?.value,
          name: ax.name?.value,
          description: ax.description?.value,
          value: ax.value?.value !== undefined ? String(ax.value.value) : undefined,
          properties: props,
        });
      }
    }

    // Step 3: Fuse all 4 data streams into SemanticNodes
    const sessionKey = pageSession.sessionId ?? 'root';
    const bpIdToRefLocal = new Map<number, string>();
    const semanticNodes: SemanticNode[] = [];
    this.refToBinding.clear();

    const assignRef = (sKey: string, bpId: number): string => {
      const mapKey = `${sKey}:${bpId}`;
      let ref = this.bpKeyToRef.get(mapKey);
      if (!ref) {
        ref = `e${this.nextRefCounter++}`;
        this.bpKeyToRef.set(mapKey, ref);
      }
      bpIdToRefLocal.set(bpId, ref);
      return ref;
    };

    for (const raw of probeData.nodes) {
      assignRef(sessionKey, raw.bpId);
    }

    const roleNameCounts = new Map<string, number>();

    for (const raw of probeData.nodes) {
      const ref = bpIdToRefLocal.get(raw.bpId)!;
      const cdpMeta = bpIdToCdp.get(raw.bpId);
      const backendNodeId = cdpMeta?.backendNodeId ?? 0;
      const axMeta = backendNodeId ? backendIdToAx.get(backendNodeId) : undefined;

      const finalRole = this.resolveFusedRole(raw, axMeta?.role);
      const finalName = (raw.name || axMeta?.name || '').trim();
      const finalValue = raw.value !== undefined ? raw.value : axMeta?.value;

      const states = { ...raw.states };
      if (axMeta?.properties) {
        if (axMeta.properties.disabled === true) states.disabled = true;
        if (axMeta.properties.expanded !== undefined && states.expanded === undefined) {
          states.expanded = Boolean(axMeta.properties.expanded);
        }
        if (axMeta.properties.checked !== undefined && states.checked === undefined) {
          states.checked = axMeta.properties.checked === 'mixed' ? 'mixed' : Boolean(axMeta.properties.checked);
        }
        if (axMeta.properties.invalid && axMeta.properties.invalid !== 'false') {
          states.invalid = true;
        }
      }

      const mergedTriggerSet = new Set<ActionTrigger>(raw.triggers ?? []);
      if (options.lightweight) {
        // Preserve previously known C++ listener triggers during lightweight batch scans to avoid false delta churn!
        const cached = this.knownCdpTriggersByRef.get(ref);
        if (cached) {
          for (const t of cached) mergedTriggerSet.add(t);
        }
      } else if (backendNodeId > 0) {
        const discoveredCdp: ActionTrigger[] = [];
        const directCdpTriggers = cdpListenersMap.get(backendNodeId);
        if (directCdpTriggers) {
          for (const t of directCdpTriggers) {
            mergedTriggerSet.add(t);
            discoveredCdp.push(t);
          }
        }
        const inheritedCdpTriggers = delegatedRowBackendIds.get(backendNodeId);
        if (inheritedCdpTriggers) {
          for (const t of inheritedCdpTriggers) {
            mergedTriggerSet.add(t);
            discoveredCdp.push(t);
          }
        }
        if (discoveredCdp.length > 0) {
          this.knownCdpTriggersByRef.set(ref, discoveredCdp);
        } else {
          this.knownCdpTriggersByRef.delete(ref);
        }
      }

      const finalTriggers = Array.from(mergedTriggerSet);
      const finalInteractive = raw.interactive || finalTriggers.length > 0;
      const finalInteractiveSource =
        raw.interactiveSource ?? (finalTriggers.length > 0 ? 'listener' : undefined);

      const occludedByRef = raw.occludedByBpId ? bpIdToRefLocal.get(raw.occludedByBpId) : undefined;
      const occludedBy = occludedByRef
        ? `${occludedByRef}${raw.occludedByDesc ? ` (${raw.occludedByDesc})` : ''}`
        : raw.occludedByDesc;

      const signature = [
        finalRole,
        finalName,
        finalValue ?? '',
        JSON.stringify(states),
        finalTriggers.join(','),
        raw.errorMessage ?? '',
        raw.occluded ? 'occ' : 'vis',
      ].join('|');

      const rnKey = `${finalRole}::${finalName}::${raw.tag}`;
      const ordinal = roleNameCounts.get(rnKey) ?? 0;
      roleNameCounts.set(rnKey, ordinal + 1);

      const semanticNode: SemanticNode = {
        ref,
        frameId: cdpMeta?.frameId ?? 'main',
        ...(raw.framePath ? { framePath: raw.framePath } : {}),
        cdpSessionId: pageSession.sessionId,
        backendNodeId,
        tag: raw.tag,
        inputType: raw.inputType,
        domId: raw.domId,
        testId: raw.testId,
        ordinal,
        role: finalRole,
        name: finalName,
        value: finalValue,
        placeholder: raw.placeholder,
        description: raw.description ?? axMeta?.description,
        ...(raw.errorMessage ? { errorMessage: raw.errorMessage } : {}),
        interactive: finalInteractive,
        interactiveSource: finalInteractiveSource,
        ...(finalTriggers.length > 0 ? { triggers: finalTriggers } : {}),
        box: raw.rect,
        safePoint: raw.safePoint,
        inViewport: raw.inViewport,
        paintOrder: 0,
        occluded: raw.occluded,
        occludedBy,
        states,
        depth: raw.depth,
        parentRef: raw.parentBpId ? bpIdToRefLocal.get(raw.parentBpId) : undefined,
        scrollable: raw.scrollable,
        signature,
      };

      const fingerprint: NodeFingerprint = {
        role: finalRole,
        name: finalName,
        tag: raw.tag,
        placeholder: raw.placeholder,
        ordinal,
      };

      semanticNodes.push(semanticNode);
      const binding: InternalNodeBinding = {
        ref,
        bpId: raw.bpId,
        cdpSessionId: pageSession.sessionId,
        frameId: semanticNode.frameId,
        backendNodeId,
        node: semanticNode,
        fingerprint,
      };
      this.refToBinding.set(ref, binding);
      this.refFingerprints.set(ref, fingerprint);
    }

    // Append already-fetched Out-Of-Process & same-process cross-origin iframe nodes & bindings
    if (remoteOutNodes.length > 0) {
      semanticNodes.push(...remoteOutNodes);
      for (const b of remoteOutBindings) {
        this.refToBinding.set(b.ref, b);
        this.refFingerprints.set(b.ref, b.fingerprint);
      }
    }

    // Optional Step 4: Set-of-Mark (SoM) Visual Annotated Screenshot OR Clean Screenshot
    let somImagePath: string | undefined;
    if (options.somPath) {
      somImagePath = await this.captureSomScreenshot(pageSession, semanticNodes, options.somPath);
    }

    let screenshotPath: string | undefined;
    if (options.screenshotPath) {
      screenshotPath = await this.captureCleanScreenshot(pageSession, options.screenshotPath, {
        fullPage: options.fullPage,
        screenshotRef: options.screenshotRef,
      });
    }

    const visibleInteractiveCount = semanticNodes.filter((n) => n.interactive && !n.occluded).length;
    const occludedCount = semanticNodes.filter((n) => n.interactive && n.occluded).length;
    const activeModalRef = probeData.activeModalBpId ? bpIdToRefLocal.get(probeData.activeModalBpId) : undefined;
    const focusedRef = probeData.focusedBpId ? bpIdToRefLocal.get(probeData.focusedBpId) : undefined;

    const isSameUrl = this.lastUrl === probeData.url && this.lastNodes.length > 0;
    let useDelta =
      !options.full &&
      !options.find &&
      !options.scopeRef &&
      !options.interactiveOnly &&
      !options.viewportOnly &&
      isSameUrl;
    let delta = useDelta ? computeSnapshotDelta(this.lastNodes, semanticNodes) : undefined;

    // Auto-promote huge SPA in-page view swaps (>60% churn & >40 changes) to Full mode for cleaner spatial reading
    if (useDelta && delta && semanticNodes.length >= 12) {
      const churn = delta.added.length + delta.changed.length + delta.removedRefs.length;
      if (churn > Math.max(40, Math.floor(semanticNodes.length * 0.6))) {
        useDelta = false;
        delta = undefined;
      }
    }

    this.lastUrl = probeData.url;
    this.lastNodes = semanticNodes;

    const scanDurationMs = Math.round((performance.now() - startTime) * 10) / 10;

    const uiAnomalies = (probeData.uiAnomalies ?? []).map((ua) => ({
      kind: ua.kind,
      detail: ua.detail,
      bpId: ua.bpId,
      ref: ua.bpId ? bpIdToRefLocal.get(ua.bpId) : undefined,
    }));

    const partialResult: Omit<SnapshotResult, 'formatted'> = {
      mode: useDelta ? 'delta' : 'full',
      url: probeData.url,
      title: probeData.title,
      viewport: probeData.viewport,
      timestamp: Date.now(),
      scanDurationMs,
      totalDomNodes: probeData.totalDomNodes,
      visibleInteractiveCount,
      occludedCount,
      activeModalRef,
      focusedRef,
      nodes: semanticNodes,
      ...(uiAnomalies.length > 0 ? { uiAnomalies } : {}),
      perfMetrics: probeData.perfMetrics,
      delta,
      somImagePath,
      screenshotPath,
    };

    return {
      ...partialResult,
      formatted: formatSnapshotText(partialResult, options),
    };
  }

  /**
   * Queries Blink's C++ event listener registry for the entire DOM subtree in 1 single RPC (~1.5ms),
   * discovering pre-existing addEventListener('dblclick' | 'contextmenu' | 'dragstart') bindings
   * even when attaching to already-open tabs via `bp attach --chrome`!
   */
  private async collectCdpSubtreeListeners(
    pageSession: CdpSession
  ): Promise<Map<number, Set<ActionTrigger>>> {
    const out = new Map<number, Set<ActionTrigger>>();
    const objectGroup = 'bp-ev-probe';
    try {
      const rootEval = await pageSession.send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
        expression: 'document.body || document.documentElement',
        objectGroup,
      });
      const objectId = rootEval.result?.objectId;
      if (!objectId) return out;

      const res = await pageSession.send<{
        listeners?: Array<{ type: string; backendNodeId?: number }>;
      }>('DOMDebugger.getEventListeners', {
        objectId,
        depth: -1,
        pierce: true,
      });

      for (const l of res.listeners ?? []) {
        const bId = l.backendNodeId;
        if (!bId) continue;
        let mapped: ActionTrigger | undefined;
        switch (l.type) {
          case 'dblclick':
            mapped = 'dblclick';
            break;
          case 'click':
            mapped = 'click';
            break;
          case 'contextmenu':
            mapped = 'rightclick';
            break;
          case 'dragstart':
            mapped = 'drag';
            break;
        }
        if (mapped) {
          let set = out.get(bId);
          if (!set) {
            set = new Set<ActionTrigger>();
            out.set(bId, set);
          }
          set.add(mapped);
        }
      }
    } catch {
      // Ignore if DOMDebugger domain unavailable
    } finally {
      await pageSession
        .send('Runtime.releaseObjectGroup', { objectGroup })
        .catch(() => {});
    }
    return out;
  }

  /**
   * Semantic Ref Self-Healing:
   * When React/Vue unmounts and remounts a component subtree (invalidating old DOM node identity),
   * re-scans and re-binds the requested ref to the matching newly-mounted element if unambiguous.
   */
  async tryHealDetachedRef(
    mux: CdpMultiplexer,
    pageSession: CdpSession,
    staleRef: string
  ): Promise<InternalNodeBinding | undefined> {
    const fp = this.refFingerprints.get(staleRef);
    if (!fp) return undefined;

    await this.captureSnapshot(mux, pageSession, { full: true });
    const direct = this.refToBinding.get(staleRef);
    if (direct && !direct.node.occluded) return direct;

    const candidates = Array.from(this.refToBinding.values()).filter(
      (b) =>
        !b.node.occluded &&
        b.fingerprint.role === fp.role &&
        b.fingerprint.name === fp.name &&
        b.fingerprint.tag === fp.tag
    );

    const matched =
      candidates.find((c) => c.fingerprint.ordinal === fp.ordinal) ??
      (candidates.length === 1 ? candidates[0] : undefined);

    if (!matched) return undefined;

    const healedBinding: InternalNodeBinding = {
      ...matched,
      ref: staleRef,
      node: { ...matched.node, ref: staleRef },
    };
    this.refToBinding.set(staleRef, healedBinding);
    return healedBinding;
  }

  public async scrollFrameOwnerIntoView(
    parentPageSession: CdpSession,
    frameId?: string,
    frameUrl?: string
  ): Promise<boolean> {
    if (frameId) {
      const owner = await parentPageSession
        .send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId }, 1500)
        .catch(() => null);
      if (owner?.backendNodeId) {
        await parentPageSession
          .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, 1500)
          .catch(() => {});
        return true;
      }
    }
    if (frameUrl) {
      const scrolled = await parentPageSession
        .send<{ result?: { value?: boolean } }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const iframes = Array.from(document.querySelectorAll('iframe'));
              const found = iframes.find(f => f.src && (${JSON.stringify(frameUrl)}.startsWith(f.src) || f.src.startsWith(${JSON.stringify(frameUrl)})));
              if (!found) return false;
              const r = found.getBoundingClientRect();
              if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
                found.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                return true;
              }
              return false;
            })()`,
            returnByValue: true,
          },
          1500
        )
        .catch(() => null);
      return Boolean(scrolled?.result?.value);
    }
    return false;
  }

  public async resolveFrameOwnerOffset(
    parentPageSession: CdpSession,
    frameId?: string,
    frameUrl?: string
  ): Promise<{ x: number; y: number; selector?: string } | null> {
    // Strategy 1: CDP DOM.getFrameOwner -> DOM.getBoxModel + DOM.describeNode for Playwright frameLocator selector!
    if (frameId) {
      const owner = await parentPageSession
        .send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId }, 1500)
        .catch(() => null);
      if (owner?.backendNodeId) {
        const [boxModel, desc] = await Promise.all([
          parentPageSession
            .send<{ model?: { content?: number[] } }>(
              'DOM.getBoxModel',
              { backendNodeId: owner.backendNodeId },
              1500
            )
            .catch(() => null),
          parentPageSession
            .send<{ node?: { attributes?: string[] } }>(
              'DOM.describeNode',
              { backendNodeId: owner.backendNodeId },
              1500
            )
            .catch(() => null),
        ]);
        const contentQuad = boxModel?.model?.content;
        if (Array.isArray(contentQuad) && contentQuad.length >= 2) {
          let selector: string | undefined;
          const attrs = desc?.node?.attributes ?? [];
          for (let i = 0; i < attrs.length; i += 2) {
            if (attrs[i] === 'id' && attrs[i + 1]) {
              selector = `iframe[id="${attrs[i + 1].replace(/"/g, '\\"')}"]`;
              break;
            }
            if (attrs[i] === 'name' && attrs[i + 1]) {
              selector = `iframe[name="${attrs[i + 1].replace(/"/g, '\\"')}"]`;
            }
          }
          if (!selector && frameUrl) {
            selector = `iframe[src="${frameUrl.replace(/"/g, '\\"')}"]`;
          }
          return { x: contentQuad[0], y: contentQuad[1], selector };
        }
      }
    }

    // Strategy 2: Match <iframe> element src inside parent document
    if (frameUrl) {
      const rectEval = await parentPageSession
        .send<{ result?: { value?: { x: number; y: number; selector?: string } | null } }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const iframes = Array.from(document.querySelectorAll('iframe'));
              const found = iframes.find(f => f.src && (${JSON.stringify(frameUrl)}.startsWith(f.src) || f.src.startsWith(${JSON.stringify(frameUrl)})));
              if (!found) return null;
              const r = found.getBoundingClientRect();
              const sel = found.id ? 'iframe[id="' + found.id + '"]' : found.name ? 'iframe[name="' + found.name + '"]' : 'iframe[src="' + found.getAttribute('src') + '"]';
              return { x: r.left + found.clientLeft, y: r.top + found.clientTop, selector: sel };
            })()`,
            returnByValue: true,
          },
          1500
        )
        .catch(() => null);
      if (rectEval?.result?.value) {
        return rectEval.result.value;
      }
    }

    return null;
  }

  public async resolveOopIframeOffset(
    parentPageSession: CdpSession,
    childSession: CdpSession
  ): Promise<{ x: number; y: number; selector?: string } | null> {
    if (
      childSession.parentSessionId &&
      parentPageSession.sessionId &&
      childSession.parentSessionId !== parentPageSession.sessionId
    ) {
      return null;
    }
    return this.resolveFrameOwnerOffset(
      parentPageSession,
      childSession.targetInfo?.targetId,
      childSession.targetInfo?.url
    );
  }

  /**
   * Pierces same-site cross-origin iframes (e.g. billing.corp.com inside app.corp.com, or localhost:p2 inside localhost:p1)
   * and sandboxed iframes that Chromium keeps inside the same renderer process (no OOPIF target) yet blocks from JS contentDocument!
   */
  private async scanSameProcessCrossOriginFrames(
    pageSession: CdpSession,
    rootTree: any,
    scannedOopFrameIds: Set<string>,
    outNodes: SemanticNode[],
    outBindings: InternalNodeBinding[],
    inpageScanArg: string
  ): Promise<void> {
    if (!rootTree?.frame || !Array.isArray(rootTree.childFrames) || rootTree.childFrames.length === 0) {
      return;
    }

    const mainOrigin: string = rootTree.frame.securityOrigin ?? '';
    const fastScanExpr = `window.__bp?.runtimeVersion === ${JSON.stringify(BP_VERSION)} ? window.__bp.scan(${inpageScanArg}) : null`;

    const visitChildren = async (children: any[], ancestorSelectors: string[]) => {
      await Promise.all(
        children.map(async (child) => {
          const frame = child?.frame;
          if (!frame?.id || scannedOopFrameIds.has(frame.id)) return;

          const childOrigin: string = frame.securityOrigin ?? '';
          const childUrl: string = frame.url ?? '';
          const isBlankSameOrigin =
            (!childUrl || childUrl === 'about:blank' || childUrl === 'about:srcdoc') &&
            childOrigin === mainOrigin;
          const isCrossOriginOrSandboxed =
            !isBlankSameOrigin &&
            childOrigin !== '' &&
            (childOrigin !== mainOrigin || childOrigin === 'null');

          let nextAncestors = ancestorSelectors;
          if (isCrossOriginOrSandboxed) {
            try {
              const offset = await this.resolveFrameOwnerOffset(pageSession, frame.id, childUrl);
              if (offset) {
                if (offset.selector) nextAncestors = [...ancestorSelectors, offset.selector];
                let contextId = pageSession.getDefaultContextId(frame.id);
                if (contextId === undefined) {
                  const isolated = await pageSession
                    .send<{ executionContextId?: number }>('Page.createIsolatedWorld', {
                      frameId: frame.id,
                      worldName: '__bp_xo__',
                      grantUniveralAccess: false,
                    })
                    .catch(() => null);
                  contextId = isolated?.executionContextId;
                }
                if (contextId !== undefined) {
                  let evalRes = await pageSession.send<{ result?: { value?: InPageScanPayload | null } }>(
                    'Runtime.evaluate',
                    {
                      contextId,
                      expression: fastScanExpr,
                      returnByValue: true,
                    },
                    4000
                  );
                  if (!evalRes.result?.value) {
                    await this.ensureInPageRuntime(pageSession, contextId);
                    evalRes = await pageSession.send<{ result?: { value?: InPageScanPayload | null } }>(
                      'Runtime.evaluate',
                      {
                        contextId,
                        expression: `window.__bp.scan(${inpageScanArg})`,
                        returnByValue: true,
                      },
                      4000
                    );
                  }
                  const payload = evalRes.result?.value;
                  if (payload && payload.nodes.length > 0) {
                    this.ingestRemoteFrameNodes({
                      payload,
                      mapKeyPrefix: `xo:${frame.id}`,
                      frameId: frame.id,
                      cdpSessionId: pageSession.sessionId,
                      contextId,
                      crossOriginFrameId: frame.id,
                      offset,
                      ancestorFramePath: ancestorSelectors,
                      outNodes,
                      outBindings,
                    });
                  }
                }
              }
            } catch {
              // ignore detached/navigating cross-origin child frame
            }
          }

          if (Array.isArray(child.childFrames) && child.childFrames.length > 0) {
            await visitChildren(child.childFrames, nextAncestors);
          }
        })
      );
    };

    await visitChildren(rootTree.childFrames, []);
  }

  private ingestRemoteFrameNodes(args: {
    payload: InPageScanPayload;
    mapKeyPrefix: string;
    frameId: string;
    cdpSessionId?: string;
    contextId?: number;
    crossOriginFrameId?: string;
    offset: { x: number; y: number; selector?: string };
    ancestorFramePath?: string[];
    outNodes: SemanticNode[];
    outBindings: InternalNodeBinding[];
  }): void {
    const {
      payload,
      mapKeyPrefix,
      frameId,
      cdpSessionId,
      contextId,
      crossOriginFrameId,
      offset,
      ancestorFramePath = [],
      outNodes,
      outBindings,
    } = args;
    const roleNameCounts = new Map<string, number>();

    for (const raw of payload.nodes) {
      const mapKey = `${mapKeyPrefix}:${raw.bpId}`;
      let ref = this.bpKeyToRef.get(mapKey);
      if (!ref) {
        ref = `e${this.nextRefCounter++}`;
        this.bpKeyToRef.set(mapKey, ref);
      }
      const adjustedBox = {
        x: Math.round((raw.rect.x + offset.x) * 10) / 10,
        y: Math.round((raw.rect.y + offset.y) * 10) / 10,
        width: raw.rect.width,
        height: raw.rect.height,
      };
      const adjustedSafePoint = raw.safePoint
        ? {
            x: Math.round((raw.safePoint.x + offset.x) * 10) / 10,
            y: Math.round((raw.safePoint.y + offset.y) * 10) / 10,
          }
        : undefined;

      const rnKey = `${raw.inferredRole}::${raw.name}::${raw.tag}`;
      const ordinal = roleNameCounts.get(rnKey) ?? 0;
      roleNameCounts.set(rnKey, ordinal + 1);
      const fingerprint: NodeFingerprint = {
        role: raw.inferredRole,
        name: raw.name,
        tag: raw.tag,
        placeholder: raw.placeholder,
        ordinal,
      };

      const prefixPath = offset.selector
        ? [...ancestorFramePath, offset.selector]
        : ancestorFramePath;
      const mergedFramePath =
        prefixPath.length > 0 || (raw.framePath && raw.framePath.length > 0)
          ? [...prefixPath, ...(raw.framePath ?? [])]
          : undefined;

      const node: SemanticNode = {
        ref,
        frameId,
        ...(mergedFramePath ? { framePath: mergedFramePath } : {}),
        cdpSessionId,
        backendNodeId: 0,
        tag: raw.tag,
        inputType: raw.inputType,
        domId: raw.domId,
        testId: raw.testId,
        ordinal,
        role: raw.inferredRole,
        name: raw.name,
        value: raw.value,
        placeholder: raw.placeholder,
        description: raw.description,
        ...(raw.errorMessage ? { errorMessage: raw.errorMessage } : {}),
        interactive: raw.interactive || Boolean(raw.triggers && raw.triggers.length > 0),
        interactiveSource: raw.interactiveSource,
        ...(raw.triggers && raw.triggers.length > 0 ? { triggers: raw.triggers } : {}),
        box: adjustedBox,
        safePoint: adjustedSafePoint,
        inViewport: raw.inViewport,
        paintOrder: 0,
        occluded: Boolean(raw.occluded),
        occludedBy: raw.occludedByDesc,
        states: raw.states,
        depth: raw.depth + 1,
        scrollable: raw.scrollable,
        signature: `${raw.inferredRole}|${raw.name}|${raw.value ?? ''}|${JSON.stringify(raw.states)}|${(raw.triggers ?? []).join(',')}|${raw.errorMessage ?? ''}|${raw.occluded ? 'occ' : 'vis'}`,
      };
      outNodes.push(node);
      const binding: InternalNodeBinding = {
        ref,
        bpId: raw.bpId,
        cdpSessionId,
        ...(contextId !== undefined ? { contextId } : {}),
        ...(crossOriginFrameId ? { crossOriginFrameId } : {}),
        frameId: node.frameId,
        backendNodeId: 0,
        node,
        fingerprint,
      };
      outBindings.push(binding);
    }
  }

  private async scanOopChildFrame(
    parentPageSession: CdpSession,
    childSession: CdpSession,
    outNodes: SemanticNode[],
    outBindings: InternalNodeBinding[],
    inpageScanArg: string
  ): Promise<void> {
    try {
      const fastScanExpr = `window.__bp?.runtimeVersion === ${JSON.stringify(BP_VERSION)} ? window.__bp.scan(${inpageScanArg}) : null`;
      const [offset, firstEval] = await Promise.all([
        this.resolveOopIframeOffset(parentPageSession, childSession),
        childSession
          .send<{ result?: { value?: InPageScanPayload | null } }>(
            'Runtime.evaluate',
            { expression: fastScanExpr, returnByValue: true },
            4000
          )
          .catch(() => null),
      ]);
      if (!offset) return;

      let payload = firstEval?.result?.value ?? null;
      if (!payload) {
        await this.ensureInPageRuntime(childSession);
        const evalRes = await childSession.send<{ result?: { value?: InPageScanPayload | null } }>(
          'Runtime.evaluate',
          {
            expression: `window.__bp.scan(${inpageScanArg})`,
            returnByValue: true,
          },
          4000
        );
        payload = evalRes.result?.value ?? null;
      }
      if (!payload || payload.nodes.length === 0) return;

      this.ingestRemoteFrameNodes({
        payload,
        mapKeyPrefix: childSession.sessionId ?? 'oop',
        frameId: childSession.targetInfo?.targetId ?? 'oop-iframe',
        cdpSessionId: childSession.sessionId,
        offset,
        outNodes,
        outBindings,
      });
    } catch {
      // ignore detached transient iframe
    }
  }

  private resolveFusedRole(raw: RawProbedNode, axRole?: string): string {
    if (raw.explicitRole) return raw.explicitRole;
    if (raw.inputType === 'file') return 'fileinput';
    if (raw.interactive && (raw.inferredRole === 'generic' || raw.inferredRole === 'text')) {
      if (axRole && axRole !== 'generic' && axRole !== 'StaticText' && axRole !== 'none') {
        return axRole.toLowerCase();
      }
      return 'button';
    }
    if (axRole && raw.inferredRole === 'generic' && axRole !== 'generic' && axRole !== 'none') {
      return axRole.toLowerCase();
    }
    return raw.inferredRole;
  }

  private async captureSomScreenshot(
    pageSession: CdpSession,
    nodes: SemanticNode[],
    somPath: string
  ): Promise<string> {
    const absPath = path.resolve(somPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const badges = nodes
      .filter((n) => n.interactive && !n.occluded && n.inViewport && n.box.width >= 4 && n.box.height >= 4)
      .slice(0, 120)
      .map((n) => ({
        ref: n.ref,
        x: n.box.x,
        y: n.box.y,
        width: n.box.width,
        height: n.box.height,
      }));

    await pageSession.send('Runtime.evaluate', {
      expression: `window.__bp.setHudVisibility(false); window.__bp.renderSomOverlay(${JSON.stringify(badges)})`,
    });

    try {
      const ext = path.extname(absPath).toLowerCase();
      const format = ext === '.png' ? 'png' : ext === '.jpg' || ext === '.jpeg' ? 'jpeg' : 'webp';
      const shot = await pageSession.send<{ data: string }>('Page.captureScreenshot', {
        format,
        ...(format !== 'png' ? { quality: 84 } : {}),
      });
      fs.writeFileSync(absPath, Buffer.from(shot.data, 'base64'));
      return absPath;
    } finally {
      await pageSession
        .send('Runtime.evaluate', {
          expression: 'window.__bp.clearSomOverlay(); window.__bp.setHudVisibility(true)',
        })
        .catch(() => {});
    }
  }

  /**
   * Captures a clean visual screenshot (NO SoM overlay boxes, HUD hidden),
   * supporting viewport, full-page (`fullPage`), and element-scoped (`screenshotRef`) captures!
   */
  public async captureCleanScreenshot(
    pageSession: CdpSession,
    outPath: string,
    opts?: { fullPage?: boolean; screenshotRef?: string }
  ): Promise<string> {
    const absPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    await pageSession
      .send('Runtime.evaluate', { expression: 'window.__bp?.clearSomOverlay(); window.__bp?.setHudVisibility(false)' })
      .catch(() => {});

    try {
      const ext = path.extname(absPath).toLowerCase();
      const wantsCrop = Boolean(opts?.screenshotRef);
      const format = wantsCrop || ext === '.png' ? 'png' : ext === '.jpg' || ext === '.jpeg' ? 'jpeg' : 'webp';

      let targetRect: Rect | undefined;
      let dpr = 1;
      if (opts?.screenshotRef) {
        const binding = this.getBinding(opts.screenshotRef);
        if (binding) {
          // Ensure target element is scrolled inside the viewport before capturing & cropping!
          await pageSession
            .send('Runtime.evaluate', {
              expression: `window.__bp?.scrollElementIntoSafeView(${binding.bpId})`,
              returnByValue: true,
            })
            .catch(() => null);
          const liveEval = await pageSession
            .send<{ result?: { value?: { rect: Rect | null; dpr: number } } }>('Runtime.evaluate', {
              expression: `({ rect: window.__bp?.getLiveRects([${binding.bpId}])?.[0] ?? null, dpr: window.devicePixelRatio || 1 })`,
              returnByValue: true,
            })
            .catch(() => null);
          dpr = Number(liveEval?.result?.value?.dpr) || 1;
          targetRect = liveEval?.result?.value?.rect ?? binding.node.box;
        }
      }

      const shot = await pageSession.send<{ data: string }>('Page.captureScreenshot', {
        format,
        ...(format !== 'png' ? { quality: 86 } : {}),
        ...(opts?.fullPage && !wantsCrop ? { captureBeyondViewport: true } : {}),
      });

      let buf: Buffer = Buffer.from(shot.data, 'base64');
      if (wantsCrop && targetRect && targetRect.width >= 2 && targetRect.height >= 2) {
        try {
          buf = cropPngBuffer(buf, {
            x: targetRect.x * dpr,
            y: targetRect.y * dpr,
            width: targetRect.width * dpr,
            height: targetRect.height * dpr,
          });
        } catch {
          // fallback to full viewport image if crop fails on non-PNG format
        }
      }

      fs.writeFileSync(absPath, buf);
      return absPath;
    } finally {
      await pageSession
        .send('Runtime.evaluate', { expression: 'window.__bp?.setHudVisibility(true)' })
        .catch(() => {});
    }
  }
}
