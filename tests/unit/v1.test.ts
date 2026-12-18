import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  BP_VERSION,
  buildActionFromCli,
  buildScopedFetchPatterns,
  computeNodePngDiff,
  cropPngBuffer,
  DaemonClient,
  DaemonServer,
  decodePngBuffer,
  DEFAULT_EXT_RELAY_PORT,
  encodePngBuffer,
  formatCompactNetworkSummary,
  isUnstableGeneratedId,
  loadBpConfig,
  parseArgv,
  redactSensitiveBody,
  runDoctor,
  synthesizePlaywrightLocator,
  TelemetryMonitor,
  TrajectoryReporter,
  translateBiDiKey,
} from '../../src/index.js';

function makeFakeSession(respBody = ''): any {
  const ee = new EventEmitter();
  (ee as any).send = async () => ({ body: respBody, base64Encoded: false });
  return ee;
}

describe('Browser-Pilot v1.0.0 Comprehensive Unit & Security Verification', () => {
  it('parses CLI negative numeric flags, -- stop separator, multi-value --header & --wait-ready accurately', () => {
    const scrollParsed = parseArgv(['act', 'scroll', '--dy', '-450', '--dx', '-120']);
    const scrollCmd = buildActionFromCli(scrollParsed.positionals, scrollParsed.flags);
    expect(scrollCmd.deltaY).toBe(-450);
    expect(scrollCmd.deltaX).toBe(-120);

    const dashVal = parseArgv(['act', 'fill', 'e5', '--', '-not-a-flag']);
    const fillCmd = buildActionFromCli(dashVal.positionals, dashVal.flags);
    expect(fillCmd.ref).toBe('e5');
    expect(fillCmd.value).toBe('-not-a-flag');

    const readyParsed = parseArgv(['act', 'click', 'e8', '--wait-ready', '850']);
    expect(buildActionFromCli(readyParsed.positionals, readyParsed.flags).readyTimeoutMs).toBe(850);

    const emuParsed = parseArgv(['emulate', '--header', 'X-A: 1', '--header', 'X-B: 2', '--network', 'slow-3g']);
    expect(emuParsed.flags['header']).toEqual(['X-A: 1', 'X-B: 2']);
    expect(emuParsed.flags['network']).toBe('slow-3g');
  });

  it('loads and merges .bprc.json config walking upward from nested project subdirectories', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-cfg-test-'));
    const nested = path.join(tmpRoot, 'apps', 'web');
    fs.mkdirSync(nested, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(tmpRoot, '.bprc.json'),
        JSON.stringify({
          defaultRole: 'qa-bot',
          readyTimeoutMs: 400,
          softErrorRules: { codeFields: ['err_no'] },
          telemetryIgnorePatterns: ['*analytics*'],
        }),
        'utf8'
      );
      const { config, loadedFrom } = loadBpConfig(nested);
      expect(config.defaultRole).toBe('qa-bot');
      expect(config.readyTimeoutMs).toBe(400);
      expect(config.softErrorRules?.codeFields).toEqual(['err_no']);
      expect(config.telemetryIgnorePatterns).toContain('*analytics*');
      expect(loadedFrom.some((p) => p.endsWith('.bprc.json'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('redacts response bodies, survives malformed percent-encoding, honors ignorePatterns & exports redacted HAR 1.2', async () => {
    // Malformed percent encoding must never throw URIError
    expect(redactSensitiveBody('100%discount=yes&password=TopSecretValue99')).toBe('100%discount=yes&password=***');

    const mon = new TelemetryMonitor(undefined, ['*thirdparty-noise*']);
    const fakeSession = makeFakeSession(
      JSON.stringify({ success: false, message: 'Token invalid', access_token: 'jwt-super-secret-9988' })
    );
    mon.attachSession(fakeSession);

    // Emit ignored noisy 500 -> should NOT appear in anomalies!
    fakeSession.emit('Network.requestWillBeSent', {
      requestId: 'noise-1',
      type: 'Fetch',
      request: { url: 'https://cdn.thirdparty-noise.com/ping', method: 'GET', headers: {} },
    });
    fakeSession.emit('Network.responseReceived', {
      requestId: 'noise-1',
      response: { status: 500, mimeType: 'application/json', headers: {} },
    });
    fakeSession.emit('Network.loadingFinished', { requestId: 'noise-1' });

    // Emit real API call with sensitive token in response body
    fakeSession.emit('Network.requestWillBeSent', {
      requestId: 'api-1',
      type: 'Fetch',
      request: {
        url: 'http://localhost/api/login',
        method: 'POST',
        headers: { Authorization: 'Bearer secret-bearer-1234' },
        postData: JSON.stringify({ user: 'alice', password: 'MyRealPassword42' }),
      },
    });
    fakeSession.emit('Network.responseReceived', {
      requestId: 'api-1',
      response: { status: 200, mimeType: 'application/json', headers: { 'Set-Cookie': 'sid=verysecretcookie9999' } },
    });
    fakeSession.emit('Network.loadingFinished', { requestId: 'api-1' });
    await mon.flushPendingBodyInspections(300);

    const anomalies = mon.getAllAnomalies();
    expect(anomalies.network).toHaveLength(1);
    expect(anomalies.network[0].reqId).toBe('api-1');
    expect(anomalies.network[0].responseBodyPreview).not.toContain('jwt-super-secret-9988');
    expect(anomalies.network[0].responseBodyPreview).toContain('***9988');

    // Verify compact MCP summary omits massive bodies while preserving actionable info
    const compact = formatCompactNetworkSummary(mon.inspectRequests({ last: 10 }));
    expect(compact).toContain('[api-1] POST http://localhost/api/login');
    expect(compact).not.toContain('MyRealPassword42');
    expect(compact).not.toContain('Set-Cookie');

    // Export HAR 1.2 and verify structure + complete secret redaction
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-har-test-'));
    try {
      const harOut = path.join(tmpDir, 'session.har');
      const { entryCount } = mon.exportHar(harOut);
      expect(entryCount).toBe(2);
      const rawHar = fs.readFileSync(harOut, 'utf8');
      expect(rawHar).not.toContain('MyRealPassword42');
      expect(rawHar).not.toContain('jwt-super-secret-9988');
      expect(rawHar).not.toContain('secret-bearer-1234');
      const parsed = JSON.parse(rawHar);
      expect(parsed.log.version).toBe('1.2');
      expect(parsed.log.entries).toHaveLength(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('filters unstable framework-generated IDs & chains Playwright frameLocator() for nested iframes', () => {
    expect(isUnstableGeneratedId(':r1a:')).toBe(true);
    expect(isUnstableGeneratedId('rc_select_0')).toBe(true);
    expect(isUnstableGeneratedId('mui-84920')).toBe(true);
    expect(isUnstableGeneratedId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isUnstableGeneratedId('submit-order-btn')).toBe(false);

    // Unstable React ID must fall back to semantic getByRole!
    expect(
      synthesizePlaywrightLocator({
        ref: 'e1',
        tag: 'button',
        role: 'button',
        name: 'Approve',
        domId: ':r3:',
        interactiveSource: 'native',
      })
    ).toBe(`page.getByRole("button", { name: "Approve" })`);

    // Nested iframe path must chain page.frameLocator(...) cleanly!
    expect(
      synthesizePlaywrightLocator({
        ref: 'e2',
        tag: 'button',
        role: 'button',
        name: 'Nested Frame Button',
        domId: 'nested-btn',
        framePath: ['iframe[id="outer"]', 'iframe[id="inner"]'],
        interactiveSource: 'native',
      })
    ).toBe(`page.frameLocator("iframe[id=\\"outer\\"]").frameLocator("iframe[id=\\"inner\\"]").locator("[id=\\"nested-btn\\"]")`);

    // Verify Response-stage mock + emulation + scroll compile cleanly in TrajectoryReporter
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-v1-spec-'));
    try {
      const rep = new TrajectoryReporter();
      rep.recordEmulation({ device: 'mobile', colorScheme: 'dark', timezoneId: 'Asia/Tokyo' });
      rep.recordMockRule({ urlPattern: '*/api/profile', stage: 'Response', patchJson: { role: 'admin' } });
      rep.recordAction({
        ok: true,
        status: 'OK',
        action: { op: 'scroll', deltaX: 0, deltaY: -400 },
        durationMs: 10,
        causal: { verified: true, retried: false, signals: ['scroll_changed'], settleDurationMs: 5 },
        telemetry: { totalRequests: 0, causalRequests: 0, completedUrls: [], networkAnomalies: [], consoleAnomalies: [], downloads: [] },
        snapshot: {
          mode: 'delta',
          url: 'http://localhost',
          title: 'Test',
          viewport: { width: 390, height: 844 },
          timestamp: Date.now(),
          scanDurationMs: 2,
          totalDomNodes: 5,
          visibleInteractiveCount: 1,
          occludedCount: 0,
          nodes: [],
          formatted: '[Delta] ok',
        },
        formatted: '[Result] OK',
      });
      const specPath = path.join(tmpDir, 'v1.spec.ts');
      rep.exportPlaywrightSpec(specPath);
      const code = fs.readFileSync(specPath, 'utf8');
      expect(code).toContain('test.use(');
      expect(code).toContain('"colorScheme": "dark"');
      expect(code).toContain('await page.mouse.wheel(0, -400);');
      expect(code).toContain('route.fetch()');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('crops PNG buffers accurately, detects YIQ anti-aliasing & builds Response-stage Fetch patterns', () => {
    // 1. Test cropPngBuffer
    const w = 20;
    const h = 20;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inBox = x >= 5 && x < 11 && y >= 4 && y < 12;
        rgba[i] = inBox ? 10 : 250;
        rgba[i + 1] = inBox ? 120 : 250;
        rgba[i + 2] = inBox ? 220 : 250;
        rgba[i + 3] = 255;
      }
    }
    const fullPng = encodePngBuffer(w, h, rgba);
    const cropped = decodePngBuffer(cropPngBuffer(fullPng, { x: 5, y: 4, width: 6, height: 8 }));
    expect(cropped.width).toBe(6);
    expect(cropped.height).toBe(8);
    expect(cropped.rgba[0]).toBe(10);
    expect(cropped.rgba[1]).toBe(120);
    expect(cropped.rgba[2]).toBe(220);

    // 2. Test anti-aliasing edge pixel exemption (1px blended grey transition between black & white regions)
    const aaW = 12;
    const aaH = 12;
    const imgA = new Uint8Array(aaW * aaH * 4);
    const imgB = new Uint8Array(aaW * aaH * 4);
    for (let y = 0; y < aaH; y++) {
      for (let x = 0; x < aaW; x++) {
        const idx = (y * aaW + x) * 4;
        const baseVal = x < 5 ? 0 : x > 5 ? 255 : 110; // x=5 is blended AA edge
        const altVal = x < 5 ? 0 : x > 5 ? 255 : 165; // slight subpixel AA shift at x=5
        imgA[idx] = imgA[idx + 1] = imgA[idx + 2] = baseVal;
        imgA[idx + 3] = 255;
        imgB[idx] = imgB[idx + 1] = imgB[idx + 2] = altVal;
        imgB[idx + 3] = 255;
      }
    }
    const pngA = encodePngBuffer(aaW, aaH, imgA);
    const pngB = encodePngBuffer(aaW, aaH, imgB);
    const strictDiff = computeNodePngDiff(pngA, pngB, { ignoreAntialiasing: false });
    const aaAwareDiff = computeNodePngDiff(pngA, pngB, { ignoreAntialiasing: true });
    expect(strictDiff.diffPixels).toBeGreaterThan(0);
    expect(aaAwareDiff.diffPixels).toBe(0);

    // 3. Response-stage scoped Fetch patterns
    expect(
      buildScopedFetchPatterns([
        { urlPattern: '*/api/pay' },
        { urlPattern: '*/api/profile', stage: 'Response', patchJson: { role: 'admin' } },
      ])
    ).toEqual([
      { urlPattern: '*/api/pay', requestStage: 'Request' },
      { urlPattern: '*/api/profile', requestStage: 'Response' },
    ]);

    // 4. BiDi F1-F12 & Insert key mappings
    expect(translateBiDiKey('F1')).toBe('\uE031');
    expect(translateBiDiKey('F12')).toBe('\uE03C');
    expect(translateBiDiKey('Insert')).toBe('\uE016');
  });

  it('hardens /extension relay against non-extension clients, shuts down cleanly & supports persistent multiplexed DaemonClient', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-v1-daemon-'));
    const pipe =
      process.platform === 'win32' ? `\\\\.\\pipe\\bp-v1-${Date.now()}` : path.join(tmpDir, 'bp-v1.sock');
    const daemon = new DaemonServer(pipe, 45 * 60 * 1000, 0);
    await daemon.start();
    const relayPort = daemon.getExtRelayPort();
    expect(relayPort).toBeGreaterThan(0);
    try {
      // 1. Rogue local process connecting to /extension WITHOUT chrome-extension:// Origin and WITHOUT token MUST be rejected!
      const rogueExtCode = await new Promise<number>((resolve) => {
        const rogue = new WebSocket(`ws://127.0.0.1:${relayPort}/extension`);
        rogue.once('close', (code) => resolve(code));
        rogue.once('error', () => resolve(1006));
      });
      expect([1008, 1006]).toContain(rogueExtCode);

      // 2. Legitimate chrome-extension:// client connects and daemon.stop() must still close promptly without hanging!
      const validExt = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/extension`, {
          headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
        });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });

      // 3. Second distinct chrome-extension:// origin MUST be rejected while first extension owns the slot!
      const hijackCode = await new Promise<number>((resolve) => {
        const hijacker = new WebSocket(`ws://127.0.0.1:${relayPort}/extension`, {
          headers: { Origin: 'chrome-extension://evilotherextension' },
        });
        hijacker.once('close', (code) => resolve(code));
        hijacker.once('error', () => resolve(1006));
      });
      expect([1008, 1006]).toContain(hijackCode);

      // 4. Persistent multiplexed DaemonClient fires 5 concurrent pings over a single shared socket!
      const persistentClient = new DaemonClient(pipe, { persistent: true });
      const results = await Promise.all([
        persistentClient.call<{ pong: boolean; version: string; hasExtClient: boolean; extRelayPort: number }>('ping'),
        persistentClient.call<{ pong: boolean; version: string }>('ping'),
        persistentClient.call<{ pong: boolean; version: string }>('ping'),
        persistentClient.call<{ pong: boolean; version: string }>('ping'),
        persistentClient.call<{ pong: boolean; version: string }>('ping'),
      ]);
      expect(results.every((r) => r.pong && r.version === BP_VERSION)).toBe(true);
      expect(results[0].hasExtClient).toBe(true);
      expect(results[0].extRelayPort).toBe(relayPort);
      persistentClient.close();

      // 5. Doctor check against live daemon
      const doc = await runDoctor(pipe);
      expect(doc.version).toBe(BP_VERSION);
      expect(doc.formatted).toContain('extRelay=CONNECTED');

      // Ensure daemon.stop() terminates open WS clients instead of hanging!
      const stopStart = Date.now();
      await daemon.stop();
      expect(Date.now() - stopStart).toBeLessThan(2000);
      validExt.terminate();
    } finally {
      await daemon.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
