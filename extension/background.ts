/**
 * Browser-Pilot Chrome MV3 Extension Background Relay.
 * Bridges chrome.debugger (CDP 1.3) on the active tab to local Browser-Pilot Daemon (ws://127.0.0.1:19222/extension)
 * without restarting Chrome or enabling global remote debugging flags.
 */

declare const chrome: any;

const RELAY_URL = 'ws://127.0.0.1:19222/extension';
const VIRTUAL_SESSION_ID = 'bp-ext-tab-session';
const KEEPALIVE_ALARM = 'bp-ext-keepalive';

let ws: WebSocket | null = null;
let bridgedTabId: number | null = null;
let bridgedTabInfo: { title: string; url: string } = { title: '', url: '' };

function startKeepalive(): void {
  try {
    chrome.alarms?.create?.(KEEPALIVE_ALARM, { periodInMinutes: 0.35 });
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

async function attachAndBridgeTab(tab: any): Promise<void> {
  if (!tab?.id) return;

  if (bridgedTabId === tab.id && ws && ws.readyState === WebSocket.OPEN) {
    await detachBridge();
    return;
  }

  await detachBridge();
  bridgedTabId = tab.id;
  bridgedTabInfo = { title: tab.title ?? '', url: tab.url ?? '' };

  await chrome.debugger.attach({ tabId: bridgedTabId }, '1.3');
  chrome.action.setBadgeText({ tabId: bridgedTabId, text: 'ON' });
  chrome.action.setBadgeBackgroundColor({ tabId: bridgedTabId, color: '#059669' });

  ws = new WebSocket(RELAY_URL);
  ws.onopen = () => {
    startKeepalive();
  };
  ws.onmessage = async (event) => {
    try {
      const msg = JSON.parse(String(event.data));
      if (msg?.type === 'bp-pong') return;
      await handleIncomingCdpCommand(msg);
    } catch {
      // ignore malformed
    }
  };
  ws.onclose = () => {
    void detachBridge();
  };
}

async function detachBridge(): Promise<void> {
  stopKeepalive();
  if (bridgedTabId !== null) {
    try {
      await chrome.debugger.detach({ tabId: bridgedTabId });
    } catch {
      // already detached
    }
    chrome.action.setBadgeText({ tabId: bridgedTabId, text: '' });
    bridgedTabId = null;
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

async function handleIncomingCdpCommand(msg: any): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN || bridgedTabId === null) return;
  const { id, method, params, sessionId } = msg;

  // Emulate root Browser/Target discovery methods over single-tab chrome.debugger
  if (!sessionId) {
    if (method === 'Browser.getVersion') {
      ws.send(JSON.stringify({ id, result: { product: 'Chrome-Extension-Bridge', protocolVersion: '1.3' } }));
      return;
    }
    if (method === 'Target.setDiscoverTargets' || method === 'Target.setAutoAttach') {
      ws.send(JSON.stringify({ id, result: {} }));
      if (method === 'Target.setAutoAttach') {
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: VIRTUAL_SESSION_ID,
              waitingForDebugger: false,
              targetInfo: {
                targetId: `tab-${bridgedTabId}`,
                type: 'page',
                title: bridgedTabInfo.title,
                url: bridgedTabInfo.url,
                attached: true,
              },
            },
          })
        );
      }
      return;
    }
    if (method === 'Target.getTargets') {
      ws.send(
        JSON.stringify({
          id,
          result: {
            targetInfos: [
              {
                targetId: `tab-${bridgedTabId}`,
                type: 'page',
                title: bridgedTabInfo.title,
                url: bridgedTabInfo.url,
                attached: true,
              },
            ],
          },
        })
      );
      return;
    }
    if (method === 'Target.attachToTarget') {
      ws.send(JSON.stringify({ id, result: { sessionId: VIRTUAL_SESSION_ID } }));
      return;
    }
  }

  try {
    const result = await chrome.debugger.sendCommand({ tabId: bridgedTabId }, method, params ?? {});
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
  if (source.tabId !== bridgedTabId || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      sessionId: VIRTUAL_SESSION_ID,
      method,
      params: params ?? {},
    })
  );
});

chrome.debugger.onDetach.addListener((source: any) => {
  if (source.tabId === bridgedTabId) {
    bridgedTabId = null;
    if (ws) ws.close();
    ws = null;
  }
});

chrome.action.onClicked.addListener((tab: any) => {
  void attachAndBridgeTab(tab);
});

chrome.tabs?.onUpdated?.addListener((tabId: number, changeInfo: any, tab: any) => {
  if (tabId !== bridgedTabId || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (changeInfo.url || changeInfo.title) {
    bridgedTabInfo = {
      title: tab?.title ?? bridgedTabInfo.title,
      url: tab?.url ?? bridgedTabInfo.url,
    };
    ws.send(
      JSON.stringify({
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: {
            targetId: `tab-${bridgedTabId}`,
            type: 'page',
            title: bridgedTabInfo.title,
            url: bridgedTabInfo.url,
            attached: true,
          },
        },
      })
    );
  }
});

chrome.alarms?.onAlarm?.addListener((alarm: any) => {
  if (alarm?.name === KEEPALIVE_ALARM && ws && ws.readyState === WebSocket.OPEN) {
    ws.send('{"type":"bp-ping"}');
  }
});
