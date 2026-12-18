export function getOwnerWin(el: Element): Window {
  return el.ownerDocument?.defaultView ?? window;
}

export function isInputEl(el: Element | null | undefined): el is HTMLInputElement {
  return Boolean(el && el.tagName === 'INPUT');
}

export function isTextAreaEl(el: Element | null | undefined): el is HTMLTextAreaElement {
  return Boolean(el && el.tagName === 'TEXTAREA');
}

export function isSelectEl(el: Element | null | undefined): el is HTMLSelectElement {
  return Boolean(el && el.tagName === 'SELECT');
}

export function isLabelEl(el: Element | null | undefined): el is HTMLLabelElement {
  return Boolean(el && el.tagName === 'LABEL');
}

export function isOptionEl(el: Element | null | undefined): el is HTMLOptionElement {
  return Boolean(el && el.tagName === 'OPTION');
}

export function ownerIsIframeBody(el: Element): boolean {
  return el.tagName === 'BODY' && (el.ownerDocument !== document || window.parent !== window);
}

export function getComposedParent(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  if (root && typeof (root as ShadowRoot).host !== 'undefined' && (root as ShadowRoot).host instanceof Element) {
    return (root as ShadowRoot).host;
  }
  return null;
}

export function isComposedDescendant(ancestor: Element, node: Node | null): boolean {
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

/**
 * Resolves Open OR Closed ShadowRoot attached to `el`, checking BOTH the top-level window's
 * hook map and the element's own realm window map (for same-origin iframes).
 */
export function getShadowRoot(el: Element | null | undefined): ShadowRoot | null {
  if (!el) return null;
  if (el.shadowRoot) return el.shadowRoot;
  const fromTop = window.__bpShadowMap?.get(el);
  if (fromTop) return fromTop;
  const ownerWin = el.ownerDocument?.defaultView;
  if (ownerWin && ownerWin !== window) {
    try {
      const fromOwner = ownerWin.__bpShadowMap?.get(el);
      if (fromOwner) return fromOwner;
    } catch {
      // ignore cross-origin access
    }
  }
  return null;
}

export function deepElementFromPoint(doc: Document, x: number, y: number): Element | null {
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

export function deepActiveElement(doc: Document): Element | null {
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

export function deepQueryByBpId(bpId: number, root: Document | ShadowRoot = document): Element | null {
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

export function computeTopFrameOffset(ownerDoc: Document): { x: number; y: number } {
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

/**
 * Computes a Playwright-compatible CSS selector chain for enclosing same-origin iframes
 * (outermost -> innermost) so TrajectoryReporter can emit accurate `page.frameLocator(...)` chains.
 */
export function computeFramePath(ownerDoc: Document): string[] | undefined {
  if (ownerDoc === document) return undefined;
  const chain: string[] = [];
  let curWin: Window | null = ownerDoc.defaultView;
  let hops = 0;
  while (curWin && curWin !== window && hops < 16) {
    try {
      const frameEl = curWin.frameElement as HTMLIFrameElement | null;
      if (!frameEl) break;
      const fid = frameEl.id?.trim();
      const fname = frameEl.getAttribute('name')?.trim();
      const ftitle = frameEl.getAttribute('title')?.trim();
      const fsrc = frameEl.getAttribute('src')?.trim();
      if (fid && !fid.startsWith('__bp_')) {
        chain.unshift(`iframe[id="${fid.replace(/"/g, '\\"')}"]`);
      } else if (fname) {
        chain.unshift(`iframe[name="${fname.replace(/"/g, '\\"')}"]`);
      } else if (ftitle) {
        chain.unshift(`iframe[title="${ftitle.replace(/"/g, '\\"')}"]`);
      } else if (fsrc) {
        chain.unshift(`iframe[src="${fsrc.replace(/"/g, '\\"')}"]`);
      } else {
        const parentDoc = frameEl.ownerDocument;
        const iframes = parentDoc ? Array.from(parentDoc.querySelectorAll('iframe')) : [];
        const idx = iframes.indexOf(frameEl);
        chain.unshift(idx > 0 ? `iframe >> nth=${idx}` : 'iframe');
      }
      curWin = frameEl.ownerDocument?.defaultView ?? curWin.parent;
    } catch {
      break;
    }
    hops++;
  }
  return chain.length > 0 ? chain : undefined;
}

export function scrollEnclosingIframesIntoView(ownerDoc: Document): boolean {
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
