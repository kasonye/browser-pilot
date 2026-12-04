import fs from 'node:fs';
import path from 'node:path';
import type { CdpMultiplexer, CdpSession } from '../cdp/multiplexer.js';
import { INPAGE_BUNDLE_SOURCE } from '../inpage/generated-bundle.js';
import type { InPageScanPayload, RawProbedNode } from '../inpage/runtime.js';
import type { SemanticNode, SnapshotOptions, SnapshotResult } from '../protocol/snapshot.js';
import { computeSnapshotDelta, formatSnapshotText } from './differ.js';

interface CdpDomSnapshotNode {
  backendNodeId: number;
  paintOrder: number;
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
  frameId: string;
  backendNodeId: number;
  node: SemanticNode;
  fingerprint: NodeFingerprint;
}

/**
 * 4-Way CDP Perception Fusion Engine:
 * Combines in-page framework/hit-test probe + CDP DOMSnapshot (backendNodeId + paintOrders)
 * + CDP Accessibility.getFullAXTree + Set-of-Mark visual grounding.
 */
export class PerceptionEngine {
  private nextRefCounter = 1;
  /** Stable ref mapping across re-scans keyed by `${sessionKey}:${bpId}` */
  private readonly bpKeyToRef = new Map<string, string>();
  private readonly refToBinding = new Map<string, InternalNodeBinding>();
  /** Persistent fingerprint history enabling Semantic Ref Self-Healing across React unmount/remount */
  private readonly refFingerprints = new Map<string, NodeFingerprint>();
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

  async ensureInPageRuntime(pageSession: CdpSession): Promise<void> {
    if (!INPAGE_BUNDLE_SOURCE) return;
    const check = await pageSession
      .send<{ result?: { value?: boolean } }>('Runtime.evaluate', {
        expression: `window.__bp?.runtimeVersion === '0.5.3'`,
        returnByValue: true,
      })
      .catch(() => ({ result: { value: false } }));

    if (!check.result?.value) {
      await pageSession.send('Runtime.evaluate', {
        expression: INPAGE_BUNDLE_SOURCE,
        awaitPromise: false,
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
    await this.ensureInPageRuntime(pageSession);

    // Step 1: Run In-Page Framework & 5-Point Hit-Test Probe first (stamps data-bp-id on candidates)
    const probeEval = await pageSession.send<{ result?: { value?: InPageScanPayload } }>(
      'Runtime.evaluate',
      {
        expression: `window.__bp.scan(${options.includeNonInteractiveText !== false})`,
        returnByValue: true,
      }
    );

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
    } else if (this.lastUrl) {
      try {
        if (new URL(probeData.url).origin !== new URL(this.lastUrl).origin) {
          this.bpKeyToRef.clear();
          this.refFingerprints.clear();
        }
      } catch {
        // ignore non-standard URLs like about:blank
      }
    }

    // Step 2: Parallel CDP DOMSnapshot & Accessibility.getFullAXTree (skipped on Firefox BiDi to save 20ms!)
    const [domSnapRes, axTreeRes] = mux.isBiDi
      ? [null, { nodes: [] }]
      : await Promise.all([
          pageSession
            .send<any>('DOMSnapshot.captureSnapshot', {
              computedStyles: ['display', 'visibility', 'pointer-events'],
              includePaintOrder: true,
              includeDOMRects: false,
            })
            .catch(() => null),
          pageSession.send<{ nodes?: any[] }>('Accessibility.getFullAXTree').catch(() => ({ nodes: [] })),
        ]);

    // Map data-bp-id -> { backendNodeId, paintOrder, frameId } from DOMSnapshot
    const bpIdToCdp = new Map<number, CdpDomSnapshotNode>();
    if (domSnapRes && Array.isArray(domSnapRes.documents) && Array.isArray(domSnapRes.strings)) {
      const strs: string[] = domSnapRes.strings;
      for (const doc of domSnapRes.documents) {
        const frameId = strs[doc.frameId] ?? 'main';
        const backendIds: number[] = doc.nodes?.backendNodeId ?? [];
        const attrsList: number[][] = doc.nodes?.attributes ?? [];

        // Build nodeIndex -> paintOrder lookup from doc.layout
        const nodeIdxToPaint = new Map<number, number>();
        const layoutNodeIndices: number[] = doc.layout?.nodeIndex ?? [];
        const paintOrders: number[] = doc.layout?.paintOrders ?? [];
        for (let i = 0; i < layoutNodeIndices.length; i++) {
          nodeIdxToPaint.set(layoutNodeIndices[i], paintOrders[i] ?? 0);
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
                  paintOrder: nodeIdxToPaint.get(nodeIdx) ?? 0,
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

    // Pre-assign refs so parentBpId and occludedByBpId resolve cleanly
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

      const occludedByRef = raw.occludedByBpId ? bpIdToRefLocal.get(raw.occludedByBpId) : undefined;
      const occludedBy = occludedByRef
        ? `${occludedByRef}${raw.occludedByDesc ? ` (${raw.occludedByDesc})` : ''}`
        : raw.occludedByDesc;

      const signature = [
        finalRole,
        finalName,
        finalValue ?? '',
        JSON.stringify(states),
        raw.occluded ? 'occ' : 'vis',
      ].join('|');

      const rnKey = `${finalRole}::${finalName}::${raw.tag}`;
      const ordinal = roleNameCounts.get(rnKey) ?? 0;
      roleNameCounts.set(rnKey, ordinal + 1);

      const semanticNode: SemanticNode = {
        ref,
        frameId: cdpMeta?.frameId ?? 'main',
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
        interactive: raw.interactive,
        interactiveSource: raw.interactiveSource,
        box: raw.rect,
        safePoint: raw.safePoint,
        inViewport: raw.inViewport,
        paintOrder: cdpMeta?.paintOrder ?? 0,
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

    // Also scan any Out-Of-Process cross-origin iframes attached via Target.setAutoAttach
    const oopFrameSessions = mux.getChildFrameSessions();
    for (const childSession of oopFrameSessions) {
      await this.scanOopChildFrame(pageSession, childSession, semanticNodes);
    }

    // Optional Step 4: Set-of-Mark (SoM) Visual Annotated Screenshot
    let somImagePath: string | undefined;
    if (options.somPath) {
      somImagePath = await this.captureSomScreenshot(pageSession, semanticNodes, options.somPath);
    }

    const visibleInteractiveCount = semanticNodes.filter((n) => n.interactive && !n.occluded).length;
    const occludedCount = semanticNodes.filter((n) => n.interactive && n.occluded).length;
    const activeModalRef = probeData.activeModalBpId ? bpIdToRefLocal.get(probeData.activeModalBpId) : undefined;
    const focusedRef = probeData.focusedBpId ? bpIdToRefLocal.get(probeData.focusedBpId) : undefined;

    const isSameUrl = this.lastUrl === probeData.url && this.lastNodes.length > 0;
    const useDelta = !options.full && !options.find && !options.scopeRef && isSameUrl;
    const delta = useDelta ? computeSnapshotDelta(this.lastNodes, semanticNodes) : undefined;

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
    };

    return {
      ...partialResult,
      formatted: formatSnapshotText(partialResult, options),
    };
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
    // If captureSnapshot already recovered exact ref, return it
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

    // Alias staleRef onto the newly mounted binding so caller & batch steps continue seamlessly!
    const healedBinding: InternalNodeBinding = {
      ...matched,
      ref: staleRef,
      node: { ...matched.node, ref: staleRef },
    };
    this.refToBinding.set(staleRef, healedBinding);
    return healedBinding;
  }

  private async resolveOopIframeOffset(
    parentPageSession: CdpSession,
    childSession: CdpSession
  ): Promise<{ x: number; y: number }> {
    const frameTargetId = childSession.targetInfo?.targetId;
    const childUrl = childSession.targetInfo?.url ?? '';

    // Strategy 1: CDP DOM.getFrameOwner -> DOM.getBoxModel (exact content quad in top-level viewport)
    if (frameTargetId) {
      const owner = await parentPageSession
        .send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId: frameTargetId }, 1500)
        .catch(() => null);
      if (owner?.backendNodeId) {
        const boxModel = await parentPageSession
          .send<{ model?: { content?: number[] } }>(
            'DOM.getBoxModel',
            { backendNodeId: owner.backendNodeId },
            1500
          )
          .catch(() => null);
        const contentQuad = boxModel?.model?.content;
        if (Array.isArray(contentQuad) && contentQuad.length >= 2) {
          return { x: contentQuad[0], y: contentQuad[1] };
        }
      }
    }

    // Strategy 2: Match <iframe> element src inside parent document
    if (childUrl) {
      const rectEval = await parentPageSession
        .send<{ result?: { value?: { x: number; y: number } | null } }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const iframes = Array.from(document.querySelectorAll('iframe'));
              const found = iframes.find(f => f.src && (${JSON.stringify(childUrl)}.startsWith(f.src) || f.src.startsWith(${JSON.stringify(childUrl)})));
              if (!found) return null;
              const r = found.getBoundingClientRect();
              return { x: r.left + found.clientLeft, y: r.top + found.clientTop };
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

    return { x: 0, y: 0 };
  }

  private async scanOopChildFrame(
    parentPageSession: CdpSession,
    childSession: CdpSession,
    outNodes: SemanticNode[]
  ): Promise<void> {
    try {
      await this.ensureInPageRuntime(childSession);
      const [offset, evalRes] = await Promise.all([
        this.resolveOopIframeOffset(parentPageSession, childSession),
        childSession.send<{ result?: { value?: InPageScanPayload } }>(
          'Runtime.evaluate',
          {
            expression: 'window.__bp.scan(true)',
            returnByValue: true,
          },
          4000
        ),
      ]);
      const payload = evalRes.result?.value;
      if (!payload || payload.nodes.length === 0) return;

      const sKey = childSession.sessionId ?? 'oop';
      const roleNameCounts = new Map<string, number>();

      for (const raw of payload.nodes) {
        const mapKey = `${sKey}:${raw.bpId}`;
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

        const node: SemanticNode = {
          ref,
          frameId: childSession.targetInfo?.targetId ?? 'oop-iframe',
          cdpSessionId: childSession.sessionId,
          backendNodeId: 0,
          tag: raw.tag,
          inputType: raw.inputType,
          role: raw.inferredRole,
          name: raw.name,
          value: raw.value,
          placeholder: raw.placeholder,
          interactive: raw.interactive,
          interactiveSource: raw.interactiveSource,
          box: adjustedBox,
          safePoint: adjustedSafePoint,
          inViewport: raw.inViewport,
          paintOrder: 0,
          occluded: false,
          states: raw.states,
          depth: raw.depth + 1,
          scrollable: raw.scrollable,
          signature: `${raw.inferredRole}|${raw.name}|${raw.value ?? ''}|${JSON.stringify(raw.states)}`,
        };
        outNodes.push(node);
        const binding: InternalNodeBinding = {
          ref,
          bpId: raw.bpId,
          cdpSessionId: childSession.sessionId,
          frameId: node.frameId,
          backendNodeId: 0,
          node,
          fingerprint,
        };
        this.refToBinding.set(ref, binding);
        this.refFingerprints.set(ref, fingerprint);
      }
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
}
