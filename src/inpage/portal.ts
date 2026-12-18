import { deepActiveElement, getOwnerWin, getShadowRoot, isInputEl } from './dom-utils.js';
import { scrollElementIntoSafeView } from './scroll.js';

export function findPortalSearchInput(
  triggerBpId: number | undefined,
  getElementById: (id: number) => Element | null,
  getOrAssignId: (el: Element) => number
): { found: boolean; inputBpId?: number } {
  const triggerEl = triggerBpId ? getElementById(triggerBpId) : null;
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
    return { found: true, inputBpId: getOrAssignId(triggerEl) };
  }
  if (triggerEl) {
    const nested = triggerEl.querySelector('input[type="search"], input[type="text"], input:not([type])');
    if (isUsableInput(nested)) {
      return { found: true, inputBpId: getOrAssignId(nested) };
    }
    const controlledId = triggerEl.getAttribute('aria-controls') || triggerEl.getAttribute('aria-owns');
    if (controlledId) {
      const popup = triggerEl.ownerDocument?.getElementById(controlledId);
      const popInput = popup?.querySelector('input[type="search"], input[type="text"], input:not([type])') ?? null;
      if (isUsableInput(popInput)) {
        return { found: true, inputBpId: getOrAssignId(popInput) };
      }
    }
  }

  const active = deepActiveElement(document);
  if (isUsableInput(active)) {
    return { found: true, inputBpId: getOrAssignId(active) };
  }

  return { found: false };
}

export function findPortalOption(
  optionText: string,
  triggerBpId: number | undefined,
  getElementById: (id: number) => Element | null,
  getOrAssignId: (el: Element) => number
): { found: boolean; x?: number; y?: number; matchedText?: string; reason?: string } {
  const triggerEl = triggerBpId ? getElementById(triggerBpId) : null;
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

  const chosen =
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

  const chosenBpId = getOrAssignId(chosen);
  const viewInfo = scrollElementIntoSafeView(chosenBpId, getElementById, getOrAssignId);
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
