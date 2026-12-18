import { isInputEl, isSelectEl, isTextAreaEl } from './dom-utils.js';
import { getTrackedEventTypes } from './hooks.js';
import type { RawInteractiveSource, RawTrigger } from './types.js';

export interface FrameworkProbeResult {
  source?: RawInteractiveSource;
  triggers: RawTrigger[];
  labelHint?: string;
  disabledHint?: boolean;
}

export function inspectFrameworkBinding(el: Element): FrameworkProbeResult {
  const triggerSet = new Set<RawTrigger>();
  let source: RawInteractiveSource | undefined;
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
    } else if (key === '__ngContext__') {
      // Angular Ivy runtime: inspect ng-reflect-* hints + listener metadata
      const ngLabel = el.getAttribute('ng-reflect-label') || el.getAttribute('ng-reflect-tooltip');
      if (ngLabel) labelHint = labelHint ?? ngLabel;
      if (el.getAttribute('ng-reflect-disabled') === 'true') disabledHint = true;
      if (el.hasAttribute('ng-reflect-router-link') || el.hasAttribute('routerlink')) {
        triggerSet.add('click');
        source = source ?? 'angular';
      }
    } else if (key === '__svelte_meta') {
      // Svelte component element with tracked listeners
      const nativeEv = getTrackedEventTypes(el);
      if (nativeEv && nativeEv.size > 0) {
        source = source ?? 'svelte';
      }
    }
  }

  const htmlEl = el as HTMLElement;
  if (
    typeof htmlEl.onclick === 'function' ||
    el.hasAttribute('onclick') ||
    el.hasAttribute('@click') ||
    el.hasAttribute('(click)') ||
    el.hasAttribute('ng-click')
  ) {
    triggerSet.add('click');
    source = source ?? (el.hasAttribute('(click)') || el.hasAttribute('ng-click') ? 'angular' : 'listener');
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
    source = source ?? (el.hasAttribute('(dblclick)') || el.hasAttribute('ng-dblclick') ? 'angular' : 'listener');
  }
  if (typeof htmlEl.oncontextmenu === 'function' || el.hasAttribute('oncontextmenu')) {
    triggerSet.add('rightclick');
    source = source ?? 'listener';
  }
  if (el.getAttribute('draggable') === 'true') {
    triggerSet.add('drag');
    source = source ?? 'listener';
  }

  // Check native addEventListener WeakMap registry (supports top-level & same-origin iframe realms)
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
export function inspectDelegatedRowTriggers(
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
      const ancFw = inspectFrameworkBinding(anc);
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

export function inferDefaultRole(el: Element, tag: string, inputType?: string): string {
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
    case 'LI':
      return 'listitem';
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

function humanizeIconSlug(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b\d+\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Infers a human-readable label for nameless SVG / icon-font buttons
 * (Lucide, Ant Design icons, FontAwesome, Bootstrap Icons, Material/MDI, Heroicons).
 */
function inferIconButtonName(el: Element): string {
  // 1. Nested <svg><title>...</title></svg> or aria-label on inner svg/img
  const svgTitle = el.querySelector('svg title')?.textContent?.trim();
  if (svgTitle) return svgTitle.slice(0, 80);

  const innerImg = el.querySelector('img[alt], svg[aria-label], [data-icon], [data-lucide]');
  if (innerImg) {
    const altOrLabel =
      innerImg.getAttribute('alt')?.trim() ||
      innerImg.getAttribute('aria-label')?.trim() ||
      innerImg.getAttribute('data-icon')?.trim() ||
      innerImg.getAttribute('data-lucide')?.trim();
    if (altOrLabel) return humanizeIconSlug(altOrLabel).slice(0, 80);
  }

  // 2. Popular icon class conventions on element or immediate icon child (<i>, <span>, <svg>)
  const candidates: Element[] = [el];
  const iconChild = el.querySelector('i, svg, span[class*="icon"], span[class*="fa-"], span[class*="bi-"]');
  if (iconChild) candidates.push(iconChild);

  const iconClassRegex =
    /(?:^|\s)(?:lucide|anticon|fa|bi|mdi|ri|tabler-icon|heroicon|icon)-([a-z][a-z0-9-]+)(?=\s|$)/i;
  const genericClassWords = new Set(['solid', 'regular', 'light', 'thin', 'duotone', 'brands', 'spin', 'fw', 'lg', 'sm', 'xs', '2x', '3x', 'btn', 'button', 'wrapper', 'root', 'svg']);

  for (const cand of candidates) {
    const cls = typeof (cand as HTMLElement).className === 'string'
      ? (cand as HTMLElement).className
      : cand.getAttribute('class') ?? '';
    if (!cls) continue;
    const tokens = cls.split(/\s+/);
    for (const tok of tokens) {
      const m = iconClassRegex.exec(tok);
      if (m && m[1] && !genericClassWords.has(m[1].toLowerCase())) {
        const clean = humanizeIconSlug(m[1]);
        if (clean.length >= 2) return clean;
      }
    }
  }

  return '';
}

/**
 * Extracts associated validation error message via `aria-errormessage`, `aria-describedby`,
 * or standard framework sibling error containers (AntD / Bootstrap / MUI / ElementUI).
 */
export function extractFormErrorMessage(el: Element, isInvalid: boolean): string | undefined {
  const rootNode = el.getRootNode?.() as Document | ShadowRoot | undefined;
  const lookupById = (id: string): Element | null =>
    (rootNode && typeof (rootNode as Document).getElementById === 'function'
      ? (rootNode as Document).getElementById(id)
      : null) ??
    el.ownerDocument?.getElementById(id) ??
    null;

  const errId = el.getAttribute('aria-errormessage')?.trim();
  if (errId) {
    const txt = lookupById(errId)?.textContent?.replace(/\s+/g, ' ').trim();
    if (txt) return txt.slice(0, 120);
  }

  if (isInvalid) {
    const descBy = el.getAttribute('aria-describedby')?.trim();
    if (descBy) {
      const parts = descBy
        .split(/\s+/)
        .map((id) => lookupById(id)?.textContent?.replace(/\s+/g, ' ').trim() ?? '')
        .filter(Boolean);
      if (parts.length > 0) return parts.join(' ').slice(0, 120);
    }

    const formContainer = el.closest(
      '.ant-form-item, .form-group, .MuiFormControl-root, .el-form-item, [data-field]'
    );
    if (formContainer) {
      const errEl = formContainer.querySelector(
        '.ant-form-item-explain-error, .invalid-feedback, .MuiFormHelperText-root.Mui-error, .el-form-item__error, [role="alert"]'
      );
      const txt = errEl?.textContent?.replace(/\s+/g, ' ').trim();
      if (txt) return txt.slice(0, 120);
    }
  }
  return undefined;
}

export function extractAccessibleName(el: Element, fwLabelHint?: string): string {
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

  if (!compactText) {
    const iconName = inferIconButtonName(el);
    if (iconName) return iconName;
  }

  return compactText.slice(0, 120);
}
