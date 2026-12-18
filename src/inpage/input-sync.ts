import {
  computeTopFrameOffset,
  getOwnerWin,
  isInputEl,
  isLabelEl,
  isSelectEl,
  isTextAreaEl,
  ownerIsIframeBody,
} from './dom-utils.js';
import type { SyncValueResult } from './types.js';

function isPortalComboboxEl(el: Element): boolean {
  const roleAttr = el.getAttribute('role')?.toLowerCase();
  const hasPopup = el.getAttribute('aria-haspopup')?.toLowerCase();
  return (
    !isSelectEl(el) &&
    !(isInputEl(el) && el.type !== 'button' && !roleAttr) &&
    (roleAttr === 'combobox' ||
      hasPopup === 'listbox' ||
      hasPopup === 'menu' ||
      el.classList.contains('ant-select') ||
      el.classList.contains('ant-select-selector') ||
      el.classList.contains('dropdown-toggle'))
  );
}

/**
 * Detects modern structured contenteditable editors (ProseMirror / TipTap / Slate / Lexical /
 * CodeMirror 6 / Monaco) whose internal state trees break if mutated via `el.innerText = value`.
 */
function isStructuredRichEditor(el: Element): boolean {
  if (!(el as HTMLElement).isContentEditable) return false;
  return Boolean(
    el.classList.contains('ProseMirror') ||
      el.classList.contains('cm-content') ||
      el.getAttribute('data-slate-editor') === 'true' ||
      el.getAttribute('data-lexical-editor') === 'true' ||
      el.closest?.('.ProseMirror, [data-slate-editor="true"], [data-lexical-editor="true"], .cm-editor, .monaco-editor')
  );
}

function forwardToFormControl(el: Element): Element {
  if (isLabelEl(el) && el.control) {
    return el.control;
  }
  if (
    !isInputEl(el) &&
    !isTextAreaEl(el) &&
    !isSelectEl(el) &&
    !(el as HTMLElement).isContentEditable
  ) {
    const nestedInput = el.querySelector('input:not([type="hidden"]), textarea, select');
    if (nestedInput) return nestedInput;
  }
  return el;
}

/**
 * Framework-safe value synchronization defeating React _valueTracker, Vue v-model,
 * Rich-Text Editor (TinyMCE / Quill / ProseMirror / TipTap / Slate / Lexical) traps,
 * and Portal Comboboxes.
 */
export function syncValue(
  bpId: number,
  value: string,
  getElementById: (id: number) => Element | null
): SyncValueResult {
  let el = getElementById(bpId);
  if (!el) return { ok: false, reason: 'Element detached' };

  if (isPortalComboboxEl(el)) {
    return { ok: false, needsPortalSelect: true, reason: 'Custom portal combobox' };
  }

  el = forwardToFormControl(el);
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

  // Structured editors (ProseMirror / TipTap / Slate / Lexical / CodeMirror / Monaco):
  // Delegate to physical CDP Select-All + Input.insertText so editor document state stays intact!
  if (isStructuredRichEditor(el)) {
    return {
      ok: false,
      previousValue: ((el as HTMLElement).innerText || '').trim(),
      needsRichTextPaste: true,
      reason: 'Structured rich-text editor requires physical insertText',
    };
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
 * Preserves full parity with syncValue (portal comboboxes, rich editors, React _valueTracker).
 */
export async function syncValueHumanized(
  bpId: number,
  value: string,
  charDelayMs: number,
  getElementById: (id: number) => Element | null
): Promise<SyncValueResult> {
  if (charDelayMs <= 0 || value.length === 0) {
    return syncValue(bpId, value, getElementById);
  }

  let el = getElementById(bpId);
  if (!el) return { ok: false, reason: 'Target element detached from DOM' };

  if (isPortalComboboxEl(el)) {
    return { ok: false, needsPortalSelect: true, reason: 'Custom portal combobox' };
  }

  el = forwardToFormControl(el);

  if (isStructuredRichEditor(el)) {
    return {
      ok: false,
      previousValue: ((el as HTMLElement).innerText || '').trim(),
      needsRichTextPaste: true,
      reason: 'Structured rich-text editor requires physical insertText',
    };
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const atomicTypes = new Set(['date', 'datetime-local', 'month', 'time', 'week', 'color', 'range', 'file']);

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
    return syncValue(bpId, value, getElementById);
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

  return syncValue(bpId, value, getElementById);
}

export function resolveFillTargetBox(
  bpId: number,
  getElementById: (id: number) => Element | null
): { x: number; y: number; rect: { x: number; y: number; width: number; height: number }; isNativeSelect: boolean } | null {
  let el = getElementById(bpId);
  if (!el) return null;
  el = forwardToFormControl(el);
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

export function dispatchFileDrop(
  bpId: number,
  filesPayload: Array<{ name: string; mimeType: string; base64: string }>,
  getElementById: (id: number) => Element | null
): { ok: boolean; mode: string } {
  const el = getElementById(bpId);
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

export function dispatchHtml5DragDrop(
  srcBpId: number,
  dstBpId: number,
  getElementById: (id: number) => Element | null
): { ok: boolean; reason?: string } {
  const src = getElementById(srcBpId);
  const dst = getElementById(dstBpId);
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
