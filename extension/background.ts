/**
 * Browser-Pilot Chrome MV3 Extension Background Relay (v1.0: Multi-Tab + Auto-Reconnect + SW State Persistence).
 * Bridges chrome.debugger (CDP 1.3) on one or more live Chrome tabs (including window.open popups)
 * to the local Browser-Pilot Daemon without restarting Chrome or enabling global remote debugging flags.
 * Persists bridged tab IDs in chrome.storage.session so MV3 Service Worker restarts recover cleanly,
 * and supports custom port/token settings via chrome.storage.local (`bp_ext_port`, `bp_ext_token`).
 */

declare const chrome: any;

const DEFAULT_RELAY_PORT = 19222;
const KEEPALIVE_ALARM = 'bp-ext-keepalive';
const SESSION_STORAGE_KEY = 'bp_bridged_tab_ids';
const MAX_RECONNECT_ATTEMPTS = 5;

interface BridgedTab {
  tabId: number;
  sessionId: string;
  targetId: string;
  title: string;
  url: string;
}

let ws: WebSocket | null = null;
const bridgedTabs = new Map<number, BridgedTab>();
const sessionToTabId = new Map<string, number>();
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let manualDetach = false;

function toSessionId(tabId: number): string {
  return `bp-ext-tab-${tabId}`;
}

function toTargetId(tabId: number): string {
  return `tab-${tabId}`;
}

function parseTabIdFromTargetId(targetId?: string): number | null {
  if (!targetId) return null;
  const m = /^tab-(\d+)$/.exec(targetId);
  return m ? Number(m[1]) : null;
}

async function resolveRelayUrl(): Promise<string> {
  try {
    const cfg = await chrome.storage?.local?.get?.(['bp_ext_port', 'bp_ext_token']);
    const port = Number(cfg?.bp_ext_port) || DEFAULT_RELAY_PORT;
    const token = typeof cfg?.bp_ext_token === 'string' && cfg.bp_ext_token.trim() ? cfg.bp_ext_token.trim() : '';
    return token
      ? `ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token)}`
      : `ws://127.0.0.1:${port}/extension`;
  } catch {
    return `ws://127.0.0.1:${DEFAULT_RELAY_PORT}/extension`;
  }
}

async function persistBridgedTabs(): Promise<void> {
  try {
    await chrome.storage?.session?.set?.({
      [SESSION_STORAGE_KEY]: Array.from(bridgedTabs.keys()),
    });
  } catch {
    // ignore if storage.session unavailable
  }
}

async function restoreBridgedTabsOnWake(): Promise<void> {
  try {
    const data = await chrome.storage?.session?.get?.([SESSION_STORAGE_KEY]);
    const savedIds: number[] = Array.isArray(data?.[SESSION_STORAGE_KEY]) ? data[SESSION_STORAGE_KEY] : [];
    if (savedIds.length === 0) return;

    const liveTargets: Array<{ tabId?: number; attached?: boolean }> =
      (await chrome.debugger?.getTargets?.()) ?? [];
    const attachedTabIds = new Set(
      liveTargets.filter((t) => t.attached && typeof t.tabId === 'number').map((t) => t.tabId!)
    );

    for (const tabId of savedIds) {
      if (!attachedTabIds.has(tabId) || bridgedTabs.has(tabId)) continue;
      try {
        const tab = await chrome.tabs.get(tabId);
        const entry: BridgedTab = {
          tabId,
          sessionId: toSessionId(tabId),
          targetId: toTargetId(tabId),
          title: tab?.title ?? '',
          url: tab?.url ?? '',
        };
        bridgedTabs.set(tabId, entry);
        sessionToTabId.set(entry.sessionId, tabId);
      } catch {
        // tab closed while SW slept
      }
    }

    if (bridgedTabs.size > 0) {
      await persistBridgedTabs();
      void connectRelaySocket();
    }
  } catch {
    // ignore recovery failure
  }
}

function setTabBadge(tabId: number, text: string, color: string): void {
  try {
    chrome.action.setBadgeText({ tabId, text });
    if (color) chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch {
    // tab may have closed
  }
}

function setAllBadges(text: string, color: string): void {
  for (const tabId of bridgedTabs.keys()) {
    setTabBadge(tabId, text, color);
  }
}

function startKeepalive(): void {
  try {
    chrome.alarms?.create?.(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  } catch {
    // ignore if alarms unavailable
  }
}

function stopKeepalive(): void {
  try {
    chrome.alarms?.clear?.(KEEPALIVE_ALARM);
  } catch {
    // ignore
  }
}

function toTargetInfo(entry: BridgedTab): Record<string, unknown> {
  return {
    targetId: entry.targetId,
    type: 'page',
    title: entry.title,
    url: entry.url,
    attached: true,
  };
}

function emitAttached(entry: BridgedTab): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: entry.sessionId,
        waitingForDebugger: false,
        targetInfo: toTargetInfo(entry),
      },
    })
  );
}

function emitDetached(entry: BridgedTab): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: entry.sessionId,
        targetId: entry.targetId,
      },
    })
  );
}

async function attachSingleTab(tab: { id?: number; title?: string; url?: string }): Promise<BridgedTab | null> {
  if (!tab?.id) return null;
  const tabId = tab.id;
  const existing = bridgedTabs.get(tabId);
  if (existing) return existing;

  await chrome.debugger.attach({ tabId }, '1.3');
  const entry: BridgedTab = {
    tabId,
    sessionId: toSessionId(tabId),
    targetId: toTargetId(tabId),
    title: tab.title ?? '',
    url: tab.url ?? '',
  };
  bridgedTabs.set(tabId, entry);
  sessionToTabId.set(entry.sessionId, tabId);
  await persistBridgedTabs();
  setTabBadge(
    tabId,
    ws && ws.readyState === WebSocket.OPEN ? 'ON' : '...',
    ws && ws.readyState === WebSocket.OPEN ? '#059669' : '#d97706'
  );
  emitAttached(entry);
  return entry;
}

async function detachSingleTab(tabId: number, skipDebuggerDetach = false): Promise<void> {
  const entry = bridgedTabs.get(tabId);
  if (!entry) return;

  bridgedTabs.delete(tabId);
  sessionToTabId.delete(entry.sessionId);
  await persistBridgedTabs();
  emitDetached(entry);

  if (!skipDebuggerDetach) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // already detached
    }
  }
  setTabBadge(tabId, '', '');

  if (bridgedTabs.size === 0) {
    manualDetach = true;
    closeRelaySocket();
  }
}

function closeRelaySocket(): void {
  stopKeepalive();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
}

function scheduleReconnect(): void {
  if (manualDetach || bridgedTabs.size === 0) return;
  if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
    setAllBadges('ERR', '#dc2626');
    return;
  }
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, reconnectAttempt));
  reconnectAttempt++;
  setAllBadges('...', '#d97706');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!manualDetach && bridgedTabs.size > 0) {
      void connectRelaySocket();
    }
  }, delayMs);
}

async function connectRelaySocket(): Promise<void> {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  manualDetach = false;

  const relayUrl = await resolveRelayUrl();
  const sock = new WebSocket(relayUrl);
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock) return;
    reconnectAttempt = 0;
    startKeepalive();
    setAllBadges('ON', '#059669');
    for (const entry of bridgedTabs.values()) {
      emitAttached(entry);
    }
  };

  sock.onmessage = async (event) => {
    if (ws !== sock) return;
    try {
      const msg = JSON.parse(String(event.data));
      if (msg?.type === 'bp-pong') return;
      await handleIncomingCdpCommand(msg);
    } catch {
      // ignore malformed frames
    }
  };

  sock.onerror = () => {
    if (ws !== sock) return;
    setAllBadges('ERR', '#dc2626');
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    stopKeepalive();
    if (!manualDetach && bridgedTabs.size > 0) {
      scheduleReconnect();
    }
  };
}

async function toggleTabBridge(tab: any): Promise<void> {
  if (!tab?.id) return;

  if (bridgedTabs.has(tab.id)) {
    await detachSingleTab(tab.id);
    return;
  }

  try {
    await attachSingleTab(tab);
    await connectRelaySocket();
  } catch {
    setTabBadge(tab.id, 'ERR', '#dc2626');
  }
}

async function handleIncomingCdpCommand(msg: any): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const { id, method, params = {}, sessionId } = msg;

  // Root-level Browser / Target routing across all bridged tabs
  if (!sessionId) {
    if (method === 'Browser.getVersion') {
      ws.send(JSON.stringify({ id, result: { product: 'Chrome-Extension-Bridge', protocolVersion: '1.3' } }));
      return;
    }
    if (method === 'Browser.setDownloadBehavior' || method === 'Browser.grantPermissions') {
      ws.send(JSON.stringify({ id, result: {} }));
      return;
    }
    if (method === 'Target.setDiscoverTargets' || method === 'Target.setAutoAttach') {
      ws.send(JSON.stringify({ id, result: {} }));
      if (method === 'Target.setAutoAttach') {
        for (const entry of bridgedTabs.values()) {
          emitAttached(entry);
        }
      }
      return;
    }
    if (method === 'Target.getTargets') {
      const targetInfos = Array.from(bridgedTabs.values()).map(toTargetInfo);
      ws.send(JSON.stringify({ id, result: { targetInfos } }));
      return;
    }
    if (method === 'Target.attachToTarget') {
      const tabId = parseTabIdFromTargetId(params.targetId);
      const entry = tabId !== null ? bridgedTabs.get(tabId) : bridgedTabs.values().next().value;
      if (entry) {
        ws.send(JSON.stringify({ id, result: { sessionId: entry.sessionId } }));
      } else {
        ws.send(JSON.stringify({ id, error: { code: -32000, message: `Unknown bridged target ${params.targetId}` } }));
      }
      return;
    }
    if (method === 'Target.createTarget') {
      try {
        const created = await chrome.tabs.create({ url: params.url ?? 'about:blank', active: true });
        const entry = await attachSingleTab(created);
        ws.send(JSON.stringify({ id, result: { targetId: entry?.targetId ?? toTargetId(created.id) } }));
      } catch (err: any) {
        ws.send(JSON.stringify({ id, error: { code: -32000, message: err?.message ?? String(err) } }));
      }
      return;
    }
    if (method === 'Target.activateTarget') {
      const tabId = parseTabIdFromTargetId(params.targetId);
      if (tabId !== null) {
        await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      }
      ws.send(JSON.stringify({ id, result: {} }));
      return;
    }
    if (method === 'Target.closeTarget') {
      const tabId = parseTabIdFromTargetId(params.targetId);
      if (tabId !== null) {
        await detachSingleTab(tabId);
        await chrome.tabs.remove(tabId).catch(() => {});
      }
      ws.send(JSON.stringify({ id, result: { success: true } }));
      return;
    }
  }

  const targetTabId = sessionId ? sessionToTabId.get(sessionId) : bridgedTabs.keys().next().value;
  if (targetTabId === undefined) {
    ws.send(
      JSON.stringify({
        id,
        ...(sessionId ? { sessionId } : {}),
        error: { code: -32000, message: `No bridged tab found for session ${sessionId ?? 'root'}` },
      })
    );
    return;
  }

  try {
    const result = await chrome.debugger.sendCommand({ tabId: targetTabId }, method, params ?? {});
    ws.send(JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), result: result ?? {} }));
  } catch (err: any) {
    ws.send(
      JSON.stringify({
        id,
        ...(sessionId ? { sessionId } : {}),
        error: { code: -32000, message: err?.message ?? String(err) },
      })
    );
  }
}

chrome.debugger.onEvent.addListener((source: any, method: string, params: any) => {
  const entry = source?.tabId !== undefined ? bridgedTabs.get(source.tabId) : undefined;
  if (!entry || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      sessionId: entry.sessionId,
      method,
      params: params ?? {},
    })
  );
});

chrome.debugger.onDetach.addListener((source: any) => {
  if (source?.tabId !== undefined && bridgedTabs.has(source.tabId)) {
    void detachSingleTab(source.tabId, true);
  }
});

chrome.action.onClicked.addListener((tab: any) => {
  void toggleTabBridge(tab);
});

// Auto-bridge popup tabs (window.open / target="_blank") spawned by any currently bridged tab!
chrome.tabs?.onCreated?.addListener((tab: any) => {
  if (tab?.id && tab.openerTabId && bridgedTabs.has(tab.openerTabId) && ws && ws.readyState === WebSocket.OPEN) {
    void attachSingleTab(tab).catch(() => {});
  }
});

chrome.tabs?.onRemoved?.addListener((tabId: number) => {
  if (bridgedTabs.has(tabId)) {
    void detachSingleTab(tabId, true);
  }
});

chrome.tabs?.onUpdated?.addListener((tabId: number, changeInfo: any, tab: any) => {
  const entry = bridgedTabs.get(tabId);
  if (!entry || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (changeInfo.url || changeInfo.title) {
    entry.title = tab?.title ?? entry.title;
    entry.url = tab?.url ?? entry.url;
    ws.send(
      JSON.stringify({
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: toTargetInfo(entry),
        },
      })
    );
  }
});

chrome.alarms?.onAlarm?.addListener((alarm: any) => {
  if (alarm?.name === KEEPALIVE_ALARM) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send('{"type":"bp-ping"}');
    } else if (bridgedTabs.size > 0 && !manualDetach) {
      void connectRelaySocket();
    }
  }
});

// Recover bridged tabs if MV3 Service Worker wakes up after Chrome idle suspension
void restoreBridgedTabsOnWake();
