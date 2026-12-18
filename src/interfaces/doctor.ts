import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverFirefoxBinary } from '../bidi/firefox-launcher.js';
import { discoverBrowserBinary, getBrowserPilotHome } from '../cdp/launcher.js';
import { DaemonClient } from '../daemon/client.js';
import { DEFAULT_EXT_RELAY_PORT, getDefaultDaemonEndpoint } from '../daemon/server.js';
import { loadBpConfig } from '../protocol/config.js';
import { BP_VERSION } from '../protocol/version.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  version: string;
  platform: string;
  nodeVersion: string;
  bpHome: string;
  configFiles: string[];
  checks: DoctorCheck[];
  formatted: string;
}

function checkDevToolsActivePort(): { found: boolean; paths: string[] } {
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
  const found = candidates.filter((p) => fs.existsSync(p));
  return { found: found.length > 0, paths: found };
}

/**
 * Diagnoses local Browser-Pilot environment readiness: Node runtime, Chromium/Edge/Firefox binaries,
 * persistent daemon status & version parity, Chrome 144+ DevToolsActivePort, MV3 extension relay,
 * and active .bprc.json configuration files.
 */
export async function runDoctor(endpoint = getDefaultDaemonEndpoint()): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const bpHome = getBrowserPilotHome();
  const { loadedFrom } = loadBpConfig();

  // 1. Node.js version
  const nodeMajor = Number(process.versions.node.split('.')[0] ?? 0);
  checks.push({
    name: 'Node.js Runtime',
    ok: nodeMajor >= 20,
    detail: `v${process.versions.node} (requires >=20.19.0)`,
  });

  // 2. Chromium / Chrome / Edge binary
  try {
    const chromePath = discoverBrowserBinary('chrome');
    checks.push({ name: 'Chromium / Chrome Engine', ok: true, detail: chromePath });
  } catch (err) {
    checks.push({
      name: 'Chromium / Chrome Engine',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. Firefox BiDi binary
  try {
    const fxPath = discoverFirefoxBinary();
    checks.push({ name: 'Firefox WebDriver BiDi Engine', ok: true, detail: fxPath });
  } catch {
    checks.push({
      name: 'Firefox WebDriver BiDi Engine',
      ok: false,
      detail: 'Not installed (optional; install Firefox v129+ for --channel firefox)',
    });
  }

  // 4. Local Daemon IPC status (non-starting ping via net probe)
  try {
    const client = new DaemonClient(endpoint);
    const pong = await (client as any).sendOverOneShotSocket(
      { id: `doc_${Date.now()}`, method: 'ping' },
      1200
    );
    const res = pong.result;
    const verMatch = (res?.version ?? pong.serverVersion) === BP_VERSION;
    checks.push({
      name: 'Background Daemon',
      ok: true,
      detail: `Running (pid=${res?.pid}, version=${res?.version ?? 'unknown'}${verMatch ? '' : ` != client ${BP_VERSION}`}, sessions=[${(res?.openSessions ?? []).join(', ')}], extRelay=${res?.hasExtClient ? 'CONNECTED' : 'idle'} on :${res?.extRelayPort ?? DEFAULT_EXT_RELAY_PORT})`,
    });
  } catch {
    checks.push({
      name: 'Background Daemon',
      ok: true,
      detail: `Idle (not running; auto-starts on first bp command at ${endpoint})`,
    });
  }

  // 5. Chrome 144+ DevToolsActivePort
  const dtPort = checkDevToolsActivePort();
  checks.push({
    name: 'Chrome Live Attach (DevToolsActivePort)',
    ok: dtPort.found,
    detail: dtPort.found
      ? `Detected: ${dtPort.paths.join(', ')}`
      : 'Not active (enable chrome://inspect/#remote-debugging to use bp attach --chrome)',
  });

  // 6. Config files
  checks.push({
    name: 'Configuration (.bprc.json)',
    ok: true,
    detail: loadedFrom.length > 0 ? loadedFrom.join(', ') : 'Using defaults (no .bprc.json found)',
  });

  const lines = [
    `Browser-Pilot Doctor (v${BP_VERSION} | ${process.platform} | Node ${process.version})`,
    `Home: ${bpHome}`,
    ...checks.map((c) => `  [${c.ok ? 'OK' : 'WARN'}] ${c.name}: ${c.detail}`),
  ];

  return {
    version: BP_VERSION,
    platform: process.platform,
    nodeVersion: process.version,
    bpHome,
    configFiles: loadedFrom,
    checks,
    formatted: lines.join('\n'),
  };
}
