import { TRACKED_DOM_EVENTS } from './types.js';

export function getTrackedEventTypes(el: EventTarget): Set<string> | undefined {
  const readFromWin = (win: Window | null | undefined): Set<string> | undefined => {
    if (!win) return undefined;
    try {
      const entry = win.__bpListenerMap?.get(el);
      if (!entry) return undefined;
      if (entry instanceof Set) return entry;
      return new Set(entry.keys());
    } catch {
      return undefined;
    }
  };

  const topSet = readFromWin(window);
  if (topSet) return topSet;

  if (el instanceof Node && el.ownerDocument?.defaultView && el.ownerDocument.defaultView !== window) {
    return readFromWin(el.ownerDocument.defaultView);
  }
  return undefined;
}

export function ensureNativeEventHook(targetWin: Window = window): void {
  try {
    if (!targetWin.__bpListenerMap) {
      targetWin.__bpListenerMap = new WeakMap();
    }
    const EventTargetCtor = (targetWin as any).EventTarget;
    const ElementCtor = (targetWin as any).Element;
    if (!targetWin.__bpEventHooked && EventTargetCtor?.prototype) {
      targetWin.__bpEventHooked = true;
      const map = targetWin.__bpListenerMap;
      const origAdd = EventTargetCtor.prototype.addEventListener;
      const origRemove = EventTargetCtor.prototype.removeEventListener;

      EventTargetCtor.prototype.addEventListener = function (
        type: string,
        listener: any,
        options?: boolean | AddEventListenerOptions
      ) {
        if (listener && TRACKED_DOM_EVENTS.has(type) && ElementCtor && this instanceof ElementCtor) {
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

      EventTargetCtor.prototype.removeEventListener = function (
        type: string,
        listener: any,
        options?: boolean | EventListenerOptions
      ) {
        if (listener && TRACKED_DOM_EVENTS.has(type) && ElementCtor && this instanceof ElementCtor) {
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
  } catch {
    // Ignore cross-origin or frozen prototype realms
  }
}

export function ensureClosedShadowHook(targetWin: Window = window): void {
  try {
    if (!targetWin.__bpShadowMap) {
      targetWin.__bpShadowMap = new WeakMap<Element, ShadowRoot>();
    }
    const ElementCtor = (targetWin as any).Element;
    if (
      !targetWin.__bpShadowHooked &&
      ElementCtor?.prototype &&
      typeof ElementCtor.prototype.attachShadow === 'function'
    ) {
      targetWin.__bpShadowHooked = true;
      const shadowMap = targetWin.__bpShadowMap;
      const origAttachShadow = ElementCtor.prototype.attachShadow;
      ElementCtor.prototype.attachShadow = function (init: ShadowRootInit): ShadowRoot {
        const root = origAttachShadow.call(this, init);
        shadowMap.set(this, root);
        return root;
      };
    }
  } catch {
    // Ignore cross-origin or frozen prototype realms
  }
}

export function installWindowHooks(targetWin: Window = window): void {
  ensureNativeEventHook(targetWin);
  ensureClosedShadowHook(targetWin);
}
