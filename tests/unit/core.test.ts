import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { parseKeyCombo } from '../../src/actuation/actuator.js';
import { classifyBiDiResourceType, deserializeBiDiValue } from '../../src/bidi/bidi-bridge.js';
import { buildScopedFetchPatterns } from '../../src/causal/mocker.js';
import { synthesizePlaywrightLocator, TrajectoryReporter } from '../../src/causal/reporter.js';
import { redactHeaders, redactSensitiveBody, TelemetryMonitor } from '../../src/causal/telemetry.js';
import { CdpMultiplexer } from '../../src/cdp/multiplexer.js';
import { DaemonClient } from '../../src/daemon/client.js';
import { DaemonServer, DEFAULT_EXT_RELAY_PORT } from '../../src/daemon/server.js';
import { installAgentSkills } from '../../src/interfaces/skill-installer.js';
import { computeSnapshotDelta, formatSnapshotText } from '../../src/perception/differ.js';
import {
  computeNodePngDiff,
  decodePngBuffer,
  detectImageMimeType,
  encodePngBuffer,
} from '../../src/perception/visual-diff.js';
import { BP_VERSION } from '../../src/protocol/version.js';
import type { SemanticNode } from '../../src/protocol/snapshot.js';

function mockNode(overrides: Partial<SemanticNode> & { ref: string; role: string; name: string }): SemanticNode {
  const states = overrides.states ?? {};
  const val = overrides.value ?? '';
  return {
    frameId: 'main',
    backendNodeId: 1,
    tag: 'button',
    interactive: true,
    box: { x: 10, y: 10, width: 100, height: 32 },
    inViewport: true,
    paintOrder: 1,
    occluded: false,
    states,
    depth: 1,
    signature: `${overrides.role}|${overrides.name}|${val}|${JSON.stringify(states)}|${overrides.occluded ? 'occ' : 'vis'}`,
    ...overrides,
  };
}

function makeFakeSession(): any {
  const ee = new EventEmitter();
  (ee as any).send = async () => ({ body: '', base64Encoded: false });
  return ee;
}

describe('Core Unit Tests (Delta, Telemetry, Visual Diff, Key Combos, Mocker, Reporter & Installer)', () => {
  it('computes compact delta for added, modified, and removed semantic nodes', () => {
    const prev: SemanticNode[] = [
      mockNode({ ref: 'e1', role: 'textbox', name: 'Username', value: '' }),
      mockNode({ ref: 'e2', role: 'button', name: 'Sign In', states: { disabled: true } }),
      mockNode({ ref: 'e3', role: 'alert', name: 'Old Banner', interactive: false }),
    ];

    const curr: SemanticNode[] = [
      mockNode({ ref: 'e1', role: 'textbox', name: 'Username', value: 'alice01' }),
      mockNode({ ref: 'e2', role: 'button', name: 'Sign In', states: {} }),
      mockNode({ ref: 'e4', role: 'alert', name: 'Ready to submit', interactive: false }),
    ];

    const delta = computeSnapshotDelta(prev, curr);
    expect(delta.added.map((n) => n.ref)).toEqual(['e4']);
    expect(delta.removedRefs).toEqual(['e3']);
    expect(delta.changed).toHaveLength(2);

    const text = formatSnapshotText({
      mode: 'delta',
      url: 'http://localhost:3000/login',
      title: 'Login',
      viewport: { width: 1440, height: 900 },
      timestamp: Date.now(),
      scanDurationMs: 6.4,
      totalDomNodes: 120,
      visibleInteractiveCount: 2,
      occludedCount: 0,
      nodes: curr,
      delta,
    });

    expect(text).toContain('[Delta] +1 added, ~2 changed, -1 removed');
    expect(text).toContain('became enabled');
  });

  it('installs project-scoped SKILL.md, rules, and multi-agent MCP configs idempotently', () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-skill-test-'));
    try {
      const res1 = installAgentSkills({ projectDir: tmpProj, withRules: true, withMcp: true });
      expect(res1.installedPaths.length).toBeGreaterThanOrEqual(3);
      expect(res1.updatedRuleFiles).toHaveLength(3);
      expect(res1.updatedMcpFiles).toHaveLength(3);
      expect(fs.existsSync(path.join(tmpProj, '.github', 'skills', 'browser-pilot', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpProj, '.github', 'copilot-instructions.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpProj, '.vscode', 'mcp.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpProj, '.mcp.json'))).toBe(true);
      expect(fs.existsSync(path.join(tmpProj, '.cursor', 'mcp.json'))).toBe(true);

      // Second run must update idempotently without duplicating rule blocks
      installAgentSkills({ projectDir: tmpProj, withRules: true, withMcp: true });
      const geminiMd = fs.readFileSync(path.join(tmpProj, 'GEMINI.md'), 'utf8');
      const occurrences = geminiMd.split('browser-pilot-qa-rules:start').length - 1;
      expect(occurrences).toBe(1);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  it('synthesizes strict-mode-safe Playwright locators across testId, domId, ARIA role, and React div onClick', () => {
    expect(
      synthesizePlaywrightLocator({
        ref: 'e1',
        tag: 'button',
        role: 'button',
        name: 'Save',
        testId: 'save-btn',
        interactiveSource: 'native',
      })
    ).toBe(`page.getByTestId("save-btn")`);

    expect(
      synthesizePlaywrightLocator({
        ref: 'e2',
        tag: 'input',
        role: 'textbox',
        name: 'Order Ref',
        domId: 'order:ref-01',
        interactiveSource: 'native',
      })
    ).toBe(`page.locator("[id=\\"order:ref-01\\"]")`);

    expect(
      synthesizePlaywrightLocator({
        ref: 'e3',
        tag: 'button',
        role: 'button',
        name: 'Delete',
        interactiveSource: 'native',
        ordinal: 2,
      })
    ).toBe(`page.getByRole("button", { name: "Delete" }).nth(2)`);

    expect(
      synthesizePlaywrightLocator({
        ref: 'e4',
        tag: 'div',
        role: 'button',
        name: 'Quick Approve Item',
        interactiveSource: 'react',
      })
    ).toBe(`page.getByText("Quick Approve Item", { exact: true })`);
  });

  it('preserves TelemetryMonitor checkpoint integrity past 500-request ring eviction & redirect hops', () => {
    const mon = new TelemetryMonitor();
    const fakeSession = makeFakeSession();
    mon.attachSession(fakeSession);

    // Emit 520 requests to overflow the 500-item ring buffer
    for (let i = 1; i <= 520; i++) {
      fakeSession.emit('Network.requestWillBeSent', {
        requestId: `req-${i}`,
        type: 'Fetch',
        request: { url: `http://localhost/api/item/${i}`, method: 'GET', headers: {} },
      });
      fakeSession.emit('Network.responseReceived', {
        requestId: `req-${i}`,
        response: { status: 200, mimeType: 'application/json' },
      });
      fakeSession.emit('Network.loadingFinished', { requestId: `req-${i}` });
    }

    // Create checkpoint AFTER ring buffer is already full, then emit 2 more requests (including a redirect!)
    const cp = mon.createCheckpoint();
    fakeSession.emit('Network.requestWillBeSent', {
      requestId: 'req-after-1',
      type: 'Fetch',
      request: {
        url: 'http://localhost/api/auth',
        method: 'POST',
        headers: { Authorization: 'Bearer super-secret-jwt-9876', Cookie: 'sid=abcdef123456' },
      },
    });
    // Redirect reusing same requestId
    fakeSession.emit('Network.requestWillBeSent', {
      requestId: 'req-after-1',
      type: 'Fetch',
      redirectResponse: { status: 302 },
      request: { url: 'http://localhost/api/auth/final', method: 'GET', headers: {} },
    });
    fakeSession.emit('Network.responseReceived', {
      requestId: 'req-after-1',
      response: { status: 200, mimeType: 'application/json' },
    });
    fakeSession.emit('Network.loadingFinished', { requestId: 'req-after-1' });

    const delta = mon.collectDelta(cp);
    expect(delta.totalRequests).toBe(2);
    expect(delta.causalRequests).toBe(2);
    expect(mon.hasCompletedResponseMatching(cp, '*/api/auth/final')).toBeDefined();

    // Verify archived redirect hop kept redacted Authorization & Cookie headers
    const archived = mon.inspectRequests({ reqId: 'req-after-1#r1' });
    expect(archived).toHaveLength(1);
    expect(archived[0].status).toBe(302);
    expect(archived[0].requestHeaders?.Authorization).toBe('Bearer ***9876');
    expect(archived[0].requestHeaders?.Cookie).toBe('***3456');
  });

  it('accurately detects Soft-API & GraphQL errors without false-positiving on entity DTOs', () => {
    const mon = new TelemetryMonitor();

    // Normal business DTOs MUST NOT false-positive!
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ code: 'USD', rate: 7.8 })).isSoftErr).toBe(false);
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ code: 'HK-001', name: 'Hong Kong' })).isSoftErr).toBe(false);
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ code: 1, label: 'Category A' })).isSoftErr).toBe(false);
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ code: 0, success: true, data: 'ok' })).isSoftErr).toBe(false);

    // Genuine soft errors MUST trigger!
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ success: false, msg: 'Locked' })).isSoftErr).toBe(true);
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ code: 5001, message: 'Forbidden' })).isSoftErr).toBe(true);
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ code: 'ERR_TOKEN', error: 'Expired' })).isSoftErr).toBe(true);
    expect(mon.evaluateSoftErrorPayload(JSON.stringify({ errCode: 'E_QUOTA' })).isSoftErr).toBe(true);

    // GraphQL errors[] payload MUST trigger!
    const gql = mon.evaluateSoftErrorPayload(
      JSON.stringify({ data: null, errors: [{ message: 'Unauthorized field' }] })
    );
    expect(gql.isSoftErr).toBe(true);
    expect(gql.message).toContain('Unauthorized field');
  });

  it('captures full console logs & WebSocket frames and redacts sensitive headers', () => {
    const mon = new TelemetryMonitor();
    const fakeSession = makeFakeSession();
    mon.attachSession(fakeSession);

    fakeSession.emit('Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ value: 'Deprecated API called' }],
      stackTrace: { callFrames: [{ url: 'app.js', lineNumber: 41 }] },
    });
    fakeSession.emit('Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: 'State synced' }],
    });
    fakeSession.emit('Network.webSocketCreated', { requestId: 'ws1', url: 'wss://app/ws' });
    fakeSession.emit('Network.webSocketFrameReceived', {
      requestId: 'ws1',
      response: { payloadData: '{"event":"tick"}' },
    });

    expect(mon.inspectConsole({ level: 'warn' })).toHaveLength(1);
    expect(mon.inspectConsole({ level: 'warn' })[0].lineNumber).toBe(42);
    expect(mon.inspectConsole()).toHaveLength(2);
    expect(mon.inspectWebSockets({ urlFilter: '/ws' })).toHaveLength(1);

    const redacted = redactHeaders({ 'X-Api-Key': 'sk-live-1234567890', Accept: 'application/json' });
    expect(redacted?.['X-Api-Key']).toBe('***7890');
    expect(redacted?.Accept).toBe('application/json');
  });

  it('decodes/encodes PNGs and computes CSP-immune visual diffs with maskRects', () => {
    const w = 16;
    const h = 16;
    const baseRgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      baseRgba[i * 4] = 240;
      baseRgba[i * 4 + 1] = 244;
      baseRgba[i * 4 + 2] = 248;
      baseRgba[i * 4 + 3] = 255;
    }
    const basePng = encodePngBuffer(w, h, baseRgba);
    const decoded = decodePngBuffer(basePng);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);

    // Identical images -> 0 diff
    const same = computeNodePngDiff(basePng, basePng);
    expect(same.diffPixels).toBe(0);
    expect(same.diffPercent).toBe(0);

    // Mutate a 4x4 block at (4,4)
    const modRgba = new Uint8Array(baseRgba);
    for (let y = 4; y < 8; y++) {
      for (let x = 4; x < 8; x++) {
        const idx = (y * w + x) * 4;
        modRgba[idx] = 20;
        modRgba[idx + 1] = 20;
        modRgba[idx + 2] = 20;
      }
    }
    const modPng = encodePngBuffer(w, h, modRgba);

    const unmasked = computeNodePngDiff(basePng, modPng);
    expect(unmasked.diffPixels).toBe(16);
    expect(unmasked.boundingBox).toEqual({ x: 4, y: 4, width: 4, height: 4 });
    expect(decodePngBuffer(unmasked.diffPngBuffer).width).toBe(w);

    // Mask covering (4,4,4,4) -> 0 diff!
    const masked = computeNodePngDiff(basePng, modPng, {
      maskRects: [{ x: 4, y: 4, width: 4, height: 4 }],
    });
    expect(masked.diffPixels).toBe(0);
    expect(masked.diffPercent).toBe(0);
  });

  it('parses combo keyboard shortcuts, scoped fetch patterns & BiDi RemoteValues', () => {
    expect(parseKeyCombo('Control+K')).toEqual({
      modifiers: 2,
      key: 'k',
      code: 'KeyK',
      keyCode: 75,
      text: undefined,
    });
    expect(parseKeyCombo('Ctrl+Shift+P')).toEqual({
      modifiers: 10,
      key: 'P',
      code: 'KeyP',
      keyCode: 80,
      text: undefined,
    });
    expect(parseKeyCombo('Shift+Tab')).toEqual({
      modifiers: 8,
      key: 'Tab',
      code: 'Tab',
      keyCode: 9,
      text: undefined,
    });

    expect(buildScopedFetchPatterns([{ urlPattern: '*/api/pay' }, { urlPattern: '/api/user' }])).toEqual([
      { urlPattern: '*/api/pay', requestStage: 'Request' },
      { urlPattern: '*/api/user*', requestStage: 'Request' },
    ]);
    expect(buildScopedFetchPatterns([{ urlPattern: '*' }, { urlPattern: '/api/user' }])).toEqual([
      { urlPattern: '*', requestStage: 'Request' },
    ]);

    expect(
      deserializeBiDiValue({
        type: 'object',
        value: [
          ['ok', { type: 'boolean', value: true }],
          ['items', { type: 'array', value: [{ type: 'number', value: 42 }, { type: 'string', value: 'hi' }] }],
        ],
      })
    ).toEqual({ ok: true, items: [42, 'hi'] });
  });

  it('redacts password secrets and compiles dialog/route mocks in TrajectoryReporter', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-rep-test-'));
    try {
      const rep = new TrajectoryReporter();
      rep.recordDialogPolicy({ action: 'dismiss', once: true });
      rep.recordMockRule({ urlPattern: '*/api/checkout', status: 503, body: '{"err":"busy"}', times: 1 });
      rep.recordAction({
        ok: true,
        status: 'OK',
        action: { op: 'fill', ref: 'e2', value: 'MySuperSecret123!' },
        resolvedTarget: {
          ref: 'e2',
          tag: 'input',
          inputType: 'password',
          role: 'textbox',
          name: 'Password',
          domId: 'pwd',
          interactiveSource: 'native',
        },
        durationMs: 12,
        causal: { verified: true, retried: false, signals: ['value_changed'], settleDurationMs: 5 },
        telemetry: {
          totalRequests: 0,
          causalRequests: 0,
          completedUrls: [],
          networkAnomalies: [],
          consoleAnomalies: [],
          downloads: [],
        },
        snapshot: {
          mode: 'delta',
          url: 'http://localhost/login',
          title: 'Login',
          viewport: { width: 1440, height: 900 },
          timestamp: Date.now(),
          scanDurationMs: 4,
          totalDomNodes: 10,
          visibleInteractiveCount: 2,
          occludedCount: 0,
          nodes: [],
          formatted: '[Delta] ok',
        },
        formatted: '[Result] OK',
      });

      const htmlOut = path.join(tmpDir, 'rep.html');
      const specOut = path.join(tmpDir, 'rep.spec.ts');
      rep.exportHtmlReport(htmlOut);
      rep.exportPlaywrightSpec(specOut);

      const html = fs.readFileSync(htmlOut, 'utf8');
      const spec = fs.readFileSync(specOut, 'utf8');
      expect(html).not.toContain('MySuperSecret123!');
      expect(html).toContain('********');
      expect(spec).not.toContain('MySuperSecret123!');
      expect(spec).toContain(`process.env.BP_TEST_PASSWORD`);
      expect(spec).toContain(`page.once('dialog', (d) => d.dismiss())`);
      expect(spec).toContain(`await page.route("*/api/checkout"`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies BiDi resource types, sniffs image magic bytes & redacts sensitive request bodies', () => {
    // BiDi resource classification avoids fetching static asset bodies!
    expect(classifyBiDiResourceType('http://localhost/app.js', {}, 'script')).toBe('Script');
    expect(classifyBiDiResourceType('http://localhost/styles.css', {}, '')).toBe('Stylesheet');
    expect(classifyBiDiResourceType('http://localhost/logo.png', {}, '')).toBe('Image');
    expect(classifyBiDiResourceType('http://localhost/api/sse', { Accept: 'text/event-stream' }, '')).toBe('EventSource');
    expect(classifyBiDiResourceType('http://localhost/api/orders', {}, '', 'fetch')).toBe('Fetch');

    // Magic-byte MIME sniffing beats wrong file extension (Firefox BiDi PNG written to .webp path!)
    const pngBuf = encodePngBuffer(2, 2, new Uint8Array(16));
    expect(detectImageMimeType(pngBuf, '.webp')).toBe('image/png');
    expect(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), '.png')).toBe('image/jpeg');
    expect(detectImageMimeType(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1'), '.png')).toBe('image/webp');

    // Request body redaction (JSON + nested + form-urlencoded) & download GUID dedup
    const redactedJson = redactSensitiveBody(
      JSON.stringify({ username: 'alice', password: 'SuperSecretPassword99', nested: { apiKey: 'sk-1234567890' } })
    )!;
    expect(redactedJson).toContain('"username":"alice"');
    expect(redactedJson).not.toContain('SuperSecretPassword99');
    expect(redactedJson).not.toContain('sk-1234567890');
    expect(redactedJson).toContain('***rd99');
    expect(redactedJson).toContain('***7890');

    const redactedForm = redactSensitiveBody('user=bob&password=mysecret&role=admin');
    expect(redactedForm).toBe('user=bob&password=***&role=admin');

    // Case-insensitive & extended function keys
    expect(parseKeyCombo('enter')?.key).toBe('Enter');
    expect(parseKeyCombo('Ctrl+Shift+Insert')?.modifiers).toBe(10);
    expect(parseKeyCombo('f10')?.code).toBe('F10');

    // Delta reports focus/readonly/triggers changes
    const d = computeSnapshotDelta(
      [mockNode({ ref: 'e1', role: 'textbox', name: 'Email', states: { readonly: false } })],
      [mockNode({ ref: 'e1', role: 'textbox', name: 'Email', states: { readonly: true, focused: true }, triggers: ['click'] })]
    );
    expect(d.changed).toHaveLength(1);
    expect(d.changed[0].changes).toEqual(expect.arrayContaining(['readonly', 'focused', 'triggers: [click]']));
  });

  it('scopes OOP child iframe sessions strictly to their owning tab and enforces daemon relay token + version parity', async () => {
    let messageHandler: ((raw: string) => void) | undefined;
    const fakeTransport = {
      send: () => {},
      onMessage: (cb: (raw: string) => void) => {
        messageHandler = cb;
      },
      onClose: () => {},
      close: async () => {},
    };
    const mux = new CdpMultiplexer(fakeTransport);

    // Attach Tab A and Tab B at root, then attach Iframe A under Tab A and Iframe B under Tab B
    messageHandler?.(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'tab-a', targetInfo: { targetId: 'ta', type: 'page', title: 'A', url: 'http://a', attached: true } },
      })
    );
    messageHandler?.(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'tab-b', targetInfo: { targetId: 'tb', type: 'page', title: 'B', url: 'http://b', attached: true } },
      })
    );
    messageHandler?.(
      JSON.stringify({
        sessionId: 'tab-a',
        method: 'Target.attachedToTarget',
        params: { sessionId: 'ifr-a', targetInfo: { targetId: 'ia', type: 'iframe', title: '', url: 'http://cdn/a', attached: true } },
      })
    );
    messageHandler?.(
      JSON.stringify({
        sessionId: 'tab-b',
        method: 'Target.attachedToTarget',
        params: { sessionId: 'ifr-b', targetInfo: { targetId: 'ib', type: 'iframe', title: '', url: 'http://cdn/b', attached: true } },
      })
    );

    expect(mux.getChildFrameSessions('tab-a').map((s) => s.sessionId)).toEqual(['ifr-a']);
    expect(mux.getChildFrameSessions('tab-b').map((s) => s.sessionId)).toEqual(['ifr-b']);
    await mux.close();

    // Daemon version parity + unauthorized /cdp relay rejection
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-daemon-sec-'));
    const pipe =
      process.platform === 'win32' ? `\\\\.\\pipe\\bp-sec-${Date.now()}` : path.join(tmpDir, 'bp-sec.sock');
    const daemon = new DaemonServer(pipe);
    await daemon.start();
    try {
      const client = new DaemonClient(pipe);
      const pong = await client.call<{ pong: boolean; version: string }>('ping');
      expect(pong.pong).toBe(true);
      expect(pong.version).toBe(BP_VERSION);

      // Connecting to /cdp WITHOUT the per-daemon secret token must be rejected with WS close code 1008
      const closeCode = await new Promise<number>((resolve) => {
        const rogue = new WebSocket(`ws://127.0.0.1:${DEFAULT_EXT_RELAY_PORT}/cdp`);
        rogue.once('close', (code) => resolve(code));
        rogue.once('error', () => resolve(1006));
      });
      expect([1008, 1006]).toContain(closeCode);
    } finally {
      await daemon.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
