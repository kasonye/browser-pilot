import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBrowserPilotHome, removeDirBestEffortAsync, type LaunchedBrowser } from '../cdp/launcher.js';
import { CdpMultiplexer } from '../cdp/multiplexer.js';
import { BpError } from '../protocol/errors.js';
import type { SessionOpenParams } from '../protocol/ipc.js';
import { FirefoxBiDiBridgeTransport } from './bidi-bridge.js';

/**
 * Discovers an installed Mozilla Firefox binary (retail install or local Playwright cache)
 * across Windows, macOS, and Linux.
 */
export function discoverFirefoxBinary(explicitPath?: string): string {
  if (explicitPath) {
    if (fs.existsSync(explicitPath)) return explicitPath;
    throw new BpError('BROWSER_LAUNCH_FAILED', `Specified Firefox binary does not exist: ${explicitPath}`);
  }

  const platform = process.platform;
  const candidates: string[] = [];

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const progFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

    candidates.push(
      path.join(progFiles, 'Mozilla Firefox', 'firefox.exe'),
      path.join(progFilesX86, 'Mozilla Firefox', 'firefox.exe'),
      path.join(localAppData, 'Mozilla Firefox', 'firefox.exe'),
      path.join(progFiles, 'Firefox Nightly', 'firefox.exe'),
      path.join(progFiles, 'Firefox Developer Edition', 'firefox.exe')
    );

    // Fallback to Playwright cached Firefox builds if present
    const pwDir = path.join(localAppData, 'ms-playwright');
    if (fs.existsSync(pwDir)) {
      const entries = fs
        .readdirSync(pwDir)
        .filter((d) => d.startsWith('firefox-'))
        .sort()
        .reverse();
      for (const entry of entries) {
        candidates.push(path.join(pwDir, entry, 'firefox', 'firefox.exe'));
      }
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
      '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox'
    );
    const pwMacDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
    if (fs.existsSync(pwMacDir)) {
      const entries = fs
        .readdirSync(pwMacDir)
        .filter((d) => d.startsWith('firefox-'))
        .sort()
        .reverse();
      for (const entry of entries) {
        candidates.push(
          path.join(pwMacDir, entry, 'firefox', 'Nightly.app', 'Contents', 'MacOS', 'firefox')
        );
      }
    }
  } else {
    candidates.push('/usr/bin/firefox', '/usr/local/bin/firefox', '/snap/bin/firefox');
    const pwLinuxDir = path.join(os.homedir(), '.cache', 'ms-playwright');
    if (fs.existsSync(pwLinuxDir)) {
      const entries = fs
        .readdirSync(pwLinuxDir)
        .filter((d) => d.startsWith('firefox-'))
        .sort()
        .reverse();
      for (const entry of entries) {
        candidates.push(path.join(pwLinuxDir, entry, 'firefox', 'firefox'));
      }
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new BpError(
    'BROWSER_LAUNCH_FAILED',
    'No local Mozilla Firefox installation found.',
    { suggestion: 'Install Mozilla Firefox (v129+) or pass executablePath explicitly.' }
  );
}

/**
 * Launches Mozilla Firefox with its native W3C WebDriver BiDi Remote Agent (--remote-debugging-port 0)
 * — requiring ZERO external geckodriver binary!
 */
export async function launchManagedFirefox(options: SessionOpenParams): Promise<LaunchedBrowser> {
  const executablePath = discoverFirefoxBinary(options.executablePath);
  const safeRole = (options.role ?? options.sessionId ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeSid = (options.sessionId ?? options.role ?? 'default').replace(/[^a-zA-Z0-9._-]/g, '_');

  let ephemeralRoot: string | undefined;
  let userDataDir: string;
  let downloadDir: string;

  if (options.ephemeral) {
    ephemeralRoot = fs.mkdtempSync(path.join(os.tmpdir(), `bp-fx-ephemeral-${safeRole}-`));
    userDataDir = path.join(ephemeralRoot, 'profile');
    downloadDir = path.join(ephemeralRoot, 'downloads');
  } else {
    const bpHome = getBrowserPilotHome();
    userDataDir = path.join(bpHome, 'profiles', `firefox-${safeRole}`);
    downloadDir = path.join(bpHome, 'downloads', safeSid);
  }
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const autoDownloadMimes = [
    'application/pdf',
    'application/octet-stream',
    'text/csv',
    'text/plain',
    'application/json',
    'application/xml',
    'text/xml',
    'application/zip',
    'application/gzip',
    'application/x-tar',
    'application/rtf',
    'image/png',
    'image/jpeg',
    'image/svg+xml',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ].join(',');

  // Configure clean automation-friendly Firefox preferences enabling WebDriver BiDi (protocol = 1)
  // plus silent auto-downloads into ~/.browser-pilot/downloads/<sessionId>
  const prefs = [
    'user_pref("remote.active-protocols", 1);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("browser.tabs.warnOnClose", false);',
    'user_pref("dom.disable_open_during_load", false);',
    'user_pref("toolkit.startup.max_resumed_crashes", -1);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("browser.download.folderList", 2);',
    'user_pref("browser.download.useDownloadDir", true);',
    'user_pref("browser.download.manager.showWhenStarting", false);',
    `user_pref("browser.download.dir", ${JSON.stringify(downloadDir)});`,
    'user_pref("pdfjs.disabled", true);',
    `user_pref("browser.helperApps.neverAsk.saveToDisk", ${JSON.stringify(autoDownloadMimes)});`,
  ];
  fs.writeFileSync(path.join(userDataDir, 'user.js'), prefs.join('\n') + '\n', 'utf8');

  const args = ['-no-remote', '-profile', userDataDir, '--remote-debugging-port', '0'];
  if (options.headless) {
    args.push('-headless');
  }
  args.push('about:blank');

  const child = spawn(executablePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
    windowsHide: Boolean(options.headless),
  });

  let wsEndpoint = '';
  const stderrLogs: string[] = [];

  const handleOutput = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (stderrLogs.length < 30) stderrLogs.push(text);
    const match = text.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/);
    if (match) {
      wsEndpoint = match[1];
    }
  };

  child.stderr?.on('data', handleOutput);
  child.stdout?.on('data', handleOutput);

  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline && !wsEndpoint) {
    if (child.exitCode !== null) {
      if (ephemeralRoot) await removeDirBestEffortAsync(ephemeralRoot);
      throw new BpError(
        'BROWSER_LAUNCH_FAILED',
        `Firefox exited prematurely (code ${child.exitCode}). Logs: ${stderrLogs.join('').slice(0, 500)}`,
        { suggestion: 'Ensure this Firefox role profile is not already locked by another instance.' }
      );
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  if (!wsEndpoint) {
    child.kill();
    if (ephemeralRoot) await removeDirBestEffortAsync(ephemeralRoot);
    throw new BpError(
      'BROWSER_LAUNCH_FAILED',
      `Timed out waiting for Firefox WebDriver BiDi endpoint. Logs: ${stderrLogs.join('').slice(0, 500)}`
    );
  }

  const transport = await FirefoxBiDiBridgeTransport.connect(wsEndpoint, 20_000, {
    acceptInsecureCerts: options.ignoreHTTPSErrors !== false,
    headless: Boolean(options.headless),
  });
  const mux = new CdpMultiplexer(transport);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await mux.rootSession.send('Browser.close', undefined, 2000).catch(() => {});
    } finally {
      await mux.close();
      if (!child.killed && child.exitCode === null) {
        child.kill();
      }
      // Wait briefly for Firefox to flush SQLite profile locks cleanly
      await Promise.race([
        new Promise<void>((res) => {
          if (child.exitCode !== null) res();
          else child.once('exit', () => res());
        }),
        new Promise<void>((res) => setTimeout(res, 600)),
      ]);
      if (ephemeralRoot) {
        await removeDirBestEffortAsync(ephemeralRoot);
      }
    }
  };

  return {
    process: child,
    mux,
    executablePath,
    userDataDir,
    downloadDir,
    ephemeralRoot,
    close,
  };
}
