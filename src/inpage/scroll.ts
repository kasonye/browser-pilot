import {
  computeTopFrameOffset,
  getComposedParent,
  getOwnerWin,
  getShadowRoot,
  isInputEl,
  isTextAreaEl,
  scrollEnclosingIframesIntoView,
} from './dom-utils.js';
import { computeHitTestAndOcclusion } from './hit-test.js';
import { HUD_ROOT_ID, SOM_ROOT_ID } from './types.js';

export interface ScrollSafeViewResult {
  ok: boolean;
  scrolled: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  safePoint?: { x: number; y: number };
  occluded?: boolean;
  occludedByDesc?: string;
}

export function scrollElementIntoSafeView(
  bpId: number,
  getElementById: (id: number) => Element | null,
  getOrAssignId: (el: Element) => number
): ScrollSafeViewResult {
  const el = getElementById(bpId);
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

  const hit = computeHitTestAndOcclusion(el, rect, vw, vh, ownerDoc, frameOffset, getOrAssignId);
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
 * Deep visibility-aware text check piercing Open/Closed Shadow DOMs and Same-Origin Iframes.
 */
export function hasVisibleText(needle: string): boolean {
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
export async function scrollToFind(
  query: string,
  containerBpId: number | undefined,
  maxSteps: number,
  getElementById: (id: number) => Element | null,
  getOrAssignId: (el: Element) => number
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

  let container: Element | null = containerBpId ? getElementById(containerBpId) : null;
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
          const bpId = getOrAssignId(node);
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

  // Phase 2: Wrap-around from top if list started scrolled down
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

  // Phase 3: Horizontal sweep for wide virtualized grids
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
