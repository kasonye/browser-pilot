import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { BpError } from '../protocol/errors.js';
import type { SessionOpenParams } from '../protocol/ipc.js';
import { CdpMultiplexer } from './multiplexer.js';
import { PipeTransport } from './transport.js';

export function getBrowserPilotHome(): string {
  return process.env.BP_HOME ? path.resolve(process.env.BP_HOME) : path.join(os.homedir(), '.browser-pilot');
}

/**
 * Non-blocking best-effort recursive directory removal (yields to event loop between retries
 * so Windows file handle lock releases during browser shutdown never stall other daemon sessions).
 */
export async function removeDirBestEffortAsync(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
    }
  }
}

/** @deprecated Prefer removeDirBestEffortAsync to avoid blocking the event loop */
export function removeDirBestEffort(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    void removeDirBestEffortAsync(dirPath);
  }
}

export interface LaunchedBrowser {
  process: ChildProcess;
  mux: CdpMultiplexer;
  executablePath: string;
  userDataDir: string;
  downloadDir?: string;
  ephemeralRoot?: string;
  close: () => Promise<void>;
}

function findPlaywrightChromiumPaths(): string[] {
  const pwPaths: string[] = [];
  const platform = process.platform;
  const pwDir =
    platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright')
      : platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
        : path.join(os.homedir(), '.cache', 'ms-playwright');

  if (!fs.existsSync(pwDir)) return pwPaths;

  try {
    const entries = fs
      .readdirSync(pwDir)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const entry of entries) {
      if (platform === 'win32') {
        pwPaths.push(path.join(pwDir, entry, 'chrome-win64', 'chrome.exe'));
        pwPaths.push(path.join(pwDir, entry, 'chrome-win', 'chrome.exe'));
      } else if (platform === 'darwin') {
        pwPaths.push(path.join(pwDir, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'));
        pwPaths.push(path.join(pwDir, entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
      } else {
        pwPaths.push(path.join(pwDir, entry, 'chrome-linux', 'chrome'));
        pwPaths.push(path.join(pwDir, entry, 'chrome-linux64', 'chrome'));
      }
    }
  } catch {
    // ignore unreadable cache directory
  }
  return pwPaths;
}

/**
 * Discovers an installed Chromium-based browser binary on Windows, macOS, or Linux.
 */
export function discoverBrowserBinary(
  preferredChannel: 'chrome' | 'msedge' | 'chromium' = 'chrome',
  explicitPath?: string
): string {
  if (explicitPath) {
    if (fs.existsSync(explicitPath)) return explicitPath;
    throw new BpError('BROWSER_LAUNCH_FAILED', `Specified browser binary does not exist: ${explicitPath}`);
  }

  const platform = process.platform;
  const candidates: string[] = [];
  const pwPaths = findPlaywrightChromiumPaths();

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const progFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

    const chromePaths = [
      path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
    const edgePaths = [
      path.join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(progFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    const bravePaths = [
      path.join(progFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];

    if (preferredChannel === 'msedge') {
      candidates.push(...edgePaths, ...chromePaths, ...pwPaths, ...bravePaths);
    } else if (preferredChannel === 'chromium') {
      candidates.push(...pwPaths, ...chromePaths, ...edgePaths, ...bravePaths);
    } else {
      candidates.push(...chromePaths, ...edgePaths, ...pwPaths, ...bravePaths);
    }
  } else if (platform === 'darwin') {
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const macEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    const macChromium = '/Applications/Chromium.app/Contents/MacOS/Chromium';
    const macBrave = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
    if (preferredChannel === 'msedge') {
      candidates.push(macEdge, macChrome, macChromium, ...pwPaths, macBrave);
    } else if (preferredChannel === 'chromium') {
      candidates.push(...pwPaths, macChromium, macChrome, macEdge, macBrave);
    } else {
      candidates.push(macChrome, macEdge, macChromium, ...pwPaths, macBrave);
    }
  } else {
    const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
    const linuxChromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
    const linuxEdge = ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'];
    const linuxBrave = ['/usr/bin/brave-browser'];
    if (preferredChannel === 'msedge') {
      candidates.push(...linuxEdge, ...linuxChrome, ...linuxChromium, ...pwPaths, ...linuxBrave);
    } else if (preferredChannel === 'chromium') {
      candidates.push(...pwPaths, ...linuxChromium, ...linuxChrome, ...linuxEdge, ...linuxBrave);
    } else {
      candidates.push(...linuxChrome, ...linuxChromium, ...linuxEdge, ...pwPaths, ...linuxBrave);
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new BpError(
    'BROWSER_LAUNCH_FAILED',
    'No local Google Chrome, Microsoft Edge, or Chromium installation found.',
    { suggestion: 'Install Google Chrome or pass executablePath explicitly.' }
  );
}

/**
 * Spawns a managed Chromium browser connected via zero-overhead OS pipes (--remote-debugging-pipe).
 */
export async function launchManagedBrowser(options: SessionOpenParams): Promise<LaunchedBrowser> {
  const ch =
    options.browserChannel && options.browserChannel !== 'firefox'
      ? options.browserChannel
      : 'chrome';
  const executablePath = discoverBrowserBinary(ch, options.executablePath);
  const safeRole = (options.role ?? options.sessionId ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '_');

  let ephemeralRoot: string | undefined;
  let userDataDir: string;
  let downloadDir: string | undefined;

  if (options.ephemeral) {
    ephemeralRoot = fs.mkdtempSync(path.join(os.tmpdir(), `bp-ephemeral-${safeRole}-`));
    userDataDir = path.join(ephemeralRoot, 'profile');
    downloadDir = path.join(ephemeralRoot, 'downloads');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(downloadDir, { recursive: true });
  } else {
    const baseProfileRoot = path.join(getBrowserPilotHome(), 'profiles');
    userDataDir = path.join(baseProfileRoot, safeRole);
    fs.mkdirSync(userDataDir, { recursive: true });
  }

  const width = options.viewport?.width ?? 1440;
  const height = options.viewport?.height ?? 900;

  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-infobars',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-sync',
    '--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,CalculateNativeWinOcclusion',
    '--unsafely-disable-devtools-self-xss-warnings',
    '--edge-skip-compat-layer-relaunch',
    '--do-not-de-elevate',
    '--password-store=basic',
    '--safebrowsing-disable-download-protection',
  ];

  if (options.ignoreHTTPSErrors !== false) {
    args.push('--ignore-certificate-errors');
  }

  // Support Docker / root Linux CI environments cleanly without crashing Chromium sandbox
  if (
    process.platform === 'linux' &&
    (process.env.CI === 'true' || (typeof process.getuid === 'function' && process.getuid() === 0))
  ) {
    args.push('--no-sandbox', '--disable-dev-shm-usage');
  }

  if (options.headless) {
    args.push('--headless=new', '--hide-scrollbars', `--window-size=${width},${height}`);
  } else if (options.viewport) {
    args.push(`--window-size=${width},${height}`);
  } else {
    args.push('--start-maximized');
  }

  args.push('about:blank');

  const stderrChunks: string[] = [];
  const child = spawn(executablePath, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    detached: false,
    windowsHide: Boolean(options.headless),
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrChunks.length < 25) {
      stderrChunks.push(chunk.toString('utf8'));
    }
  });

  const pipeWrite = child.stdio[3] as Writable | null;
  const pipeRead = child.stdio[4] as Readable | null;

  if (!pipeWrite || !pipeRead) {
    child.kill();
    throw new BpError(
      'BROWSER_LAUNCH_FAILED',
      'Failed to initialize stdio[3]/stdio[4] pipes for --remote-debugging-pipe'
    );
  }

  const transport = new PipeTransport(pipeWrite, pipeRead);
  const mux = new CdpMultiplexer(transport);

  // Verify browser responds over CDP pipe immediately
  try {
    await mux.rootSession.send('Browser.getVersion', undefined, 20_000);
  } catch (err) {
    child.kill();
    await mux.close();
    if (ephemeralRoot) {
      await removeDirBestEffortAsync(ephemeralRoot);
    }
    throw new BpError(
      'BROWSER_LAUNCH_FAILED',
      `Browser process launched but failed CDP pipe handshake. Logs: ${stderrChunks.join('').slice(0, 500)}`,
      {
        cause: err,
        suggestion:
          'Another Chrome instance may already lock this role profile. Use a distinct --role name or close existing session.',
      }
    );
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await mux.rootSession.send('Browser.close', undefined, 1500).catch(() => {});
    } finally {
      await mux.close();
      if (!child.killed && child.exitCode === null) {
        child.kill();
      }
      if (ephemeralRoot) {
        await Promise.race([
          new Promise<void>((res) => {
            if (child.exitCode !== null) res();
            else child.once('exit', () => res());
          }),
          new Promise<void>((res) => setTimeout(res, 600)),
        ]);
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
