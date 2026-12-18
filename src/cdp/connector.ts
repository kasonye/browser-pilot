import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FirefoxBiDiBridgeTransport } from '../bidi/bidi-bridge.js';
import { BpError } from '../protocol/errors.js';
import type { SessionAttachParams } from '../protocol/ipc.js';
import { CdpMultiplexer } from './multiplexer.js';
import { WebSocketTransport } from './transport.js';

export interface AttachedBrowser {
  mux: CdpMultiplexer;
  wsUrl: string;
  detach: () => Promise<void>;
}

/**
 * Locates Chrome 144+ / Edge DevToolsActivePort file to initiate live --autoConnect handshake.
 */
function findDevToolsActivePortEndpoints(): string[] {
  const platform = process.platform;
  const candidates: string[] = [];

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort'),
      path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort')
    );
  } else if (platform === 'darwin') {
    const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
    candidates.push(
      path.join(appSupport, 'Google', 'Chrome', 'DevToolsActivePort'),
      path.join(appSupport, 'Microsoft Edge', 'DevToolsActivePort')
    );
  } else {
    const cfg = path.join(os.homedir(), '.config');
    candidates.push(
      path.join(cfg, 'google-chrome', 'DevToolsActivePort'),
      path.join(cfg, 'chromium', 'DevToolsActivePort'),
      path.join(cfg, 'microsoft-edge', 'DevToolsActivePort')
    );
  }

  const endpoints: string[] = [];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const lines = fs
        .readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length >= 2) {
        const port = Number(lines[0]);
        const wsPath = lines[1].startsWith('/') ? lines[1] : `/${lines[1]}`;
        if (Number.isInteger(port) && port > 0) {
          endpoints.push(`ws://127.0.0.1:${port}${wsPath}`);
        }
      }
    } catch {
      // ignore unreadable lock file
    }
  }
  return endpoints;
}

async function resolveCdpEndpoint(cdpUrl: string): Promise<string> {
  if (cdpUrl.startsWith('ws://') || cdpUrl.startsWith('wss://')) {
    return cdpUrl;
  }

  const base = cdpUrl.replace(/\/+$/, '');
  const versionUrl = base.endsWith('/json/version') ? base : `${base}/json/version`;
  try {
    const res = await fetch(versionUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as { webSocketDebuggerUrl?: string };
    if (!data.webSocketDebuggerUrl) {
      throw new Error('Missing webSocketDebuggerUrl in /json/version response');
    }
    return data.webSocketDebuggerUrl;
  } catch (err) {
    throw new BpError(
      'ATTACH_FAILED',
      `Could not resolve CDP endpoint from ${cdpUrl}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
}

/**
 * Attaches to an already-running browser without restarting it or losing authenticated cookies.
 */
export async function attachExistingBrowser(
  params: SessionAttachParams,
  extensionRelayWsUrl?: string
): Promise<AttachedBrowser> {
  if (
    params.mode === 'firefox-bidi' ||
    (params.mode === 'cdp-url' && params.cdpUrl?.replace(/\/+$/, '').endsWith('/session'))
  ) {
    const bidiUrl = params.cdpUrl ?? 'ws://127.0.0.1:9222/session';
    const bidiTransport = await FirefoxBiDiBridgeTransport.connect(bidiUrl);
    const mux = new CdpMultiplexer(bidiTransport);
    return {
      mux,
      wsUrl: bidiUrl,
      detach: async () => {
        await mux.close();
      },
    };
  }

  if (params.mode === 'chrome-auto') {
    const discovered = findDevToolsActivePortEndpoints();
    if (discovered.length === 0) {
      throw new BpError(
        'ATTACH_FAILED',
        'No active DevToolsActivePort found in local Chrome/Edge User Data directory.',
        {
          suggestion:
            'In Chrome 144+, open chrome://inspect/#remote-debugging and enable "Allow remote debugging for this browser instance", or use the Browser-Pilot Chrome Extension.',
        }
      );
    }

    // Try all discovered endpoints in order (avoids failing on a stale Edge/Beta DevToolsActivePort file!)
    let lastErr: unknown;
    for (const candidateUrl of discovered) {
      try {
        const transport = await WebSocketTransport.connect(candidateUrl, 45_000);
        const mux = new CdpMultiplexer(transport);
        await mux.rootSession.send('Browser.getVersion', undefined, 10_000);
        return {
          mux,
          wsUrl: candidateUrl,
          detach: async () => {
            await mux.close();
          },
        };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new BpError('ATTACH_FAILED', `Failed to attach to any discovered DevToolsActivePort endpoint.`);
  }

  let wsUrl: string;

  if (params.mode === 'extension') {
    if (!extensionRelayWsUrl) {
      throw new BpError(
        'ATTACH_FAILED',
        'No active Browser-Pilot Chrome Extension connection detected on local daemon.',
        {
          suggestion:
            'Load the Browser-Pilot extension in Chrome and click its toolbar icon on the tab you want to test, or use --chrome mode.',
        }
      );
    }
    wsUrl = extensionRelayWsUrl;
  } else {
    if (!params.cdpUrl) {
      throw new BpError('INVALID_PARAMS', 'cdpUrl is required when mode is cdp-url');
    }
    wsUrl = await resolveCdpEndpoint(params.cdpUrl);
  }

  // Give user up to 45s to click "Allow" on Chrome 144+ security confirmation dialog
  const transport = await WebSocketTransport.connect(wsUrl, 45_000);
  const mux = new CdpMultiplexer(transport);

  await mux.rootSession.send('Browser.getVersion', undefined, 10_000);

  return {
    mux,
    wsUrl,
    detach: async () => {
      await mux.close();
    },
  };
}
