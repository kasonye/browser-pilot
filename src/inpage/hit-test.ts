import { deepElementFromPoint, isComposedDescendant } from './dom-utils.js';
import { NATIVE_INTERACTIVE_TAGS } from './types.js';

export function describeElementShort(el: Element): string {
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
 * Verifies that every enclosing same-origin iframe along the ancestor chain is unoccluded
 * at the given top-viewport point (ptX, ptY) — catching modals/backdrops at BOTH top-level
 * and intermediate iframe levels without false positives from unrelated iframes!
 */
function findEnclosingFrameBlocker(
  ownerDoc: Document,
  topX: number,
  topY: number
): Element | null {
  if (ownerDoc === document) return null;
  // Walk up from ownerDoc to top-level document verifying each frameElement is hit in its parent document
  let curWin: Window | null = ownerDoc.defaultView;
  let hops = 0;
  while (curWin && curWin !== window && hops < 16) {
    try {
      const frameEl = curWin.frameElement as HTMLElement | null;
      if (!frameEl) break;
      const parentDoc = frameEl.ownerDocument;
      if (!parentDoc) break;

      // Compute offset of parentDoc relative to top-level document
      let parentOffX = 0;
      let parentOffY = 0;
      let ancWin: Window | null = parentDoc.defaultView;
      let ancHops = 0;
      while (ancWin && ancWin !== window && ancHops < 16) {
        const ancFrame = ancWin.frameElement as HTMLElement | null;
        if (!ancFrame) break;
        const r = ancFrame.getBoundingClientRect();
        parentOffX += r.left + (ancFrame.clientLeft || 0);
        parentOffY += r.top + (ancFrame.clientTop || 0);
        ancWin = ancFrame.ownerDocument?.defaultView ?? ancWin.parent;
        ancHops++;
      }

      const localHit = deepElementFromPoint(parentDoc, topX - parentOffX, topY - parentOffY);
      if (localHit && localHit !== frameEl && !isComposedDescendant(frameEl, localHit) && !isComposedDescendant(localHit, frameEl)) {
        return localHit;
      }

      curWin = parentDoc.defaultView ?? curWin.parent;
    } catch {
      break;
    }
    hops++;
  }
  return null;
}

/**
 * 6-point Blink hit-test solver (piercing Open/Closed Shadow DOM & nested same-origin iframes):
 * Verifies if element is truly clickable on top and computes an unoccluded safe click coordinate
 * even when center has a badge/overlay or row contains nested inline buttons.
 */
export function computeHitTestAndOcclusion(
  el: Element,
  rect: { x: number; y: number; width: number; height: number },
  vw: number,
  vh: number,
  ownerDoc: Document,
  frameOffset: { x: number; y: number },
  getOrAssignId: (target: Element) => number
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
      // Verify enclosing iframe chain is not occluded at (pt.x, pt.y)
      if (ownerDoc !== document) {
        const frameBlocker = findEnclosingFrameBlocker(ownerDoc, pt.x, pt.y);
        if (frameBlocker) {
          blockerEl = blockerEl ?? frameBlocker;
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
    occludedByBpId = getOrAssignId(attributionTarget);
    occludedByDesc = describeElementShort(attributionTarget);
  }

  return {
    inViewport: true,
    occluded: true,
    occludedByBpId,
    occludedByDesc,
  };
}
