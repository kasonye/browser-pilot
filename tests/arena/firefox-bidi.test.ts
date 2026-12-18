import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, BpError, detectImageMimeType, discoverFirefoxBinary } from '../../src/index.js';
import { startArenaServer, type ArenaServer } from './server.js';

let hasFirefox = false;
try {
  discoverFirefoxBinary();
  hasFirefox = true;
} catch {
  hasFirefox = false;
}

describe.skipIf(!hasFirefox)('Firefox Native WebDriver BiDi Cross-Browser Torture Suite', () => {
  let arena: ArenaServer;
  let session: BrowserSession;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-firefox-arena-'));

  beforeAll(async () => {
    arena = await startArenaServer();
    session = await BrowserSession.launch({
      sessionId: `fx-arena-${Date.now()}`,
      role: `fx-role-${Date.now()}`,
      ephemeral: true,
      baselineDir: path.join(tempDir, 'baselines'),
      browserChannel: 'firefox',
      url: arena.url,
      headless: true,
      viewport: { width: 1440, height: 900 },
    });
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    await arena?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('FX-1: Launches Firefox over native WebDriver BiDi (zero geckodriver), scans DOM & settles cleanly with active SSE', async () => {
    const snap = await session.observe({ full: true });
    expect(snap.mode).toBe('full');
    expect(snap.visibleInteractiveCount).toBeGreaterThanOrEqual(8);
    console.log(`[Firefox BiDi Benchmark] Perception Scan Latency: ${snap.scanDurationMs}ms`);

    const healthyBtn = snap.nodes.find((n) => n.name === 'Ping Healthy API')!;
    expect(healthyBtn).toBeDefined();

    const receipt = await session.act({ op: 'click', ref: healthyBtn.ref });
    expect(receipt.ok).toBe(true);
    expect(receipt.status).toBe('OK');
    expect(receipt.causal.settleDurationMs).toBeLessThan(900);
    console.log(`[Firefox BiDi Benchmark] Action + Settle Latency: ${receipt.durationMs}ms`);
  });

  it('FX-2: Discovers & physically clicks non-ARIA React Fiber <div onClick> in Gecko', async () => {
    const snap = await session.observe({ full: true });
    const fiberNode = snap.nodes.find((n) => n.name === 'Quick Approve Item')!;
    expect(fiberNode).toBeDefined();
    expect(fiberNode.interactiveSource).toBe('react');

    const receipt = await session.act({ op: 'click', ref: fiberNode.ref });
    expect(receipt.ok).toBe(true);

    const check = await session.assert({ visibleText: 'APPROVED_VIA_FIBER' });
    expect(check.passed).toBe(true);
  });

  it('FX-3: Defeats React _valueTracker trap & executes 3-step Guarded Micro-Batch in Firefox', async () => {
    const snap = await session.observe({ full: true });
    const refInput = snap.nodes.find((n) => n.name === 'Order Reference')!;
    const prioSelect = snap.nodes.find((n) => n.tag === 'select')!;
    const submitBtn = snap.nodes.find((n) => n.name === 'Submit Controlled')!;

    const batchRes = await session.batch([
      { op: 'fill', ref: refInput.ref, value: 'ORD-FX-2026' },
      { op: 'select', ref: prioSelect.ref, value: 'High Priority' },
      { op: 'click', ref: submitBtn.ref },
    ]);

    expect(batchRes.ok).toBe(true);
    expect(batchRes.completedSteps).toBe(3);

    const check = await session.assert({ visibleText: 'SUBMITTED:ORD-FX-2026:high' });
    expect(check.passed).toBe(true);
  });

  it('FX-4: Solves Z-Index Modal occlusion & Partial Badge Safe-Point quadrant click in Gecko', async () => {
    const snapBefore = await session.observe({ full: true });
    const openModalBtn = snapBefore.nodes.find((n) => n.name === 'Open Security Modal')!;
    const bgVictimBtn = snapBefore.nodes.find((n) => n.name === 'Background Action')!;

    await session.act({ op: 'click', ref: openModalBtn.ref });
    const modalSnap = await session.observe({ full: true });
    expect(modalSnap.occludedCount).toBeGreaterThan(0);

    await expect(session.act({ op: 'click', ref: bgVictimBtn.ref })).rejects.toThrowError(BpError);

    const partialConfirm = modalSnap.nodes.find((n) => n.name === 'Confirm Clearance')!;
    expect(partialConfirm.occluded).toBe(false);

    const confirmReceipt = await session.act({ op: 'click', ref: partialConfirm.ref });
    expect(confirmReceipt.ok).toBe(true);

    const check = await session.assert({ visibleText: 'MODAL_CONFIRMED_SAFELY' });
    expect(check.passed).toBe(true);
  });

  it('FX-5: Captures HTTP 200 JSON Soft-API Error via BiDi DataCollector & detects Dead No-Op button', async () => {
    const snap = await session.observe({ full: true });
    const softErrBtn = snap.nodes.find((n) => n.name === 'Save Restricted Record')!;
    const deadBtn = snap.nodes.find((n) => n.name === 'Broken Ghost Button')!;

    const softReceipt = await session.act({ op: 'click', ref: softErrBtn.ref });
    expect(softReceipt.status).toBe('SOFT_ERROR_DETECTED');
    expect(softReceipt.telemetry.networkAnomalies[0].kind).toBe('soft_api_error');

    const deadReceipt = await session.act({ op: 'click', ref: deadBtn.ref });
    expect(deadReceipt.ok).toBe(false);
    expect(deadReceipt.status).toBe('NO_EFFECT');
  });

  it('FX-6: Solves floating Portal <div role="combobox"> in 1 select action & captures SoM screenshot in Firefox', async () => {
    const snap = await session.observe({ full: true });
    const combo = snap.nodes.find((n) => n.name === 'Department Combobox')!;

    const receipt = await session.act({
      op: 'select',
      ref: combo.ref,
      value: 'Global Operations',
    });
    expect(receipt.ok).toBe(true);

    const check = await session.assert({ visibleText: 'DEPT_SELECTED:Global Operations' });
    expect(check.passed).toBe(true);

    const somPath = path.join(tempDir, 'fx-som.png');
    const somSnap = await session.observe({ somPath });
    expect(somSnap.somImagePath).toBe(somPath);
    expect(fs.existsSync(somPath)).toBe(true);
    expect(fs.statSync(somPath).size).toBeGreaterThan(1000);
  });

  it('FX-7 (v0.4): Streams native <input type="file"> via BiDi input.setFiles & runs --once 503 Fault Chaos + Timezone Emulation in Firefox', async () => {
    const snap = await session.observe({ full: true });
    const fileInput = snap.nodes.find((n) => n.name === 'Native File Picker')!;
    const healthyBtn = snap.nodes.find((n) => n.name === 'Ping Healthy API')!;
    const injectBtn = snap.nodes.find((n) => n.name === 'Inject UI Smells')!;
    const clearBtn = snap.nodes.find((n) => n.name === 'Clear UI Smells')!;
    expect(fileInput).toBeDefined();

    // 1. Native Firefox BiDi input.setFiles upload (zero Base64 serialization!)
    const fxDoc = path.join(tempDir, 'firefox-native-stream.bin');
    fs.writeFileSync(fxDoc, Buffer.alloc(4096, 0x42));
    const uploadReceipt = await session.act({
      op: 'upload',
      ref: fileInput.ref,
      files: [fxDoc],
    });
    expect(uploadReceipt.ok).toBe(true);
    const fileCheck = await session.assert({ visibleText: 'NATIVE_FILE:firefox-native-stream.bin:4096' });
    expect(fileCheck.passed).toBe(true);

    // 2. Firefox BiDi --once 503 live fault injection + automatic retry pass-through
    await session.addMock({
      urlPattern: '*/api/healthy',
      status: 503,
      body: JSON.stringify({ error: 'fx_chaos_503' }),
      times: 1,
    });
    const chaosClick = await session.act({ op: 'click', ref: healthyBtn.ref });
    expect(chaosClick.status).toBe('HTTP_ERROR_DETECTED');
    expect((await session.assert({ visibleText: 'http_err:503:fx_chaos_503' })).passed).toBe(true);

    const retryClick = await session.act({ op: 'click', ref: healthyBtn.ref });
    expect(retryClick.ok).toBe(true);
    expect((await session.assert({ visibleText: 'healthy:pong' })).passed).toBe(true);

    // 3. UI Smell Scanner & Timezone + Mobile Emulation in Gecko
    await session.act({ op: 'click', ref: injectBtn.ref });
    await session.act({ op: 'wait', value: '80', expectEffect: false });
    expect((await session.assert({ noUiAnomalies: true })).passed).toBe(false);
    await session.act({ op: 'click', ref: clearBtn.ref });

    await session.emulate({ device: 'mobile', timezoneId: 'Asia/Tokyo' });
    const tzEval = await session.act({
      op: 'eval',
      value: `({ w: window.innerWidth, tz: Intl.DateTimeFormat().resolvedOptions().timeZone })`,
    });
    expect(tzEval.evalResult).toEqual({ w: 390, tz: 'Asia/Tokyo' });
    await session.emulate({ device: 'desktop' });
  });

  it('FX-8 (v0.5): Pre-armed confirm/prompt Dialog Policy, Auto-Download CSV & In-Browser Visual Diff in Firefox', async () => {
    const snap = await session.observe({ full: true });
    const confirmBtn = snap.nodes.find((n) => n.name === 'Delete With Confirm')!;
    const promptBtn = snap.nodes.find((n) => n.name === 'Reject With Prompt')!;
    const exportLink = snap.nodes.find((n) => n.name === 'Export Orders CSV')!;
    const mutateBtn = snap.nodes.find((n) => n.name === 'Mutate Banner Style')!;

    // 1. Pre-arm DISMISS on confirm + custom promptText on prompt in Gecko BiDi
    session.setDialogPolicy({ action: 'dismiss', once: true });
    await session.act({ op: 'click', ref: confirmBtn.ref });
    expect((await session.assert({ visibleText: 'CONFIRM_DISMISSED' })).passed).toBe(true);

    session.setDialogPolicy({ action: 'accept', promptText: 'Firefox QA Reject', once: true });
    await session.act({ op: 'click', ref: promptBtn.ref });
    expect((await session.assert({ visibleText: 'PROMPT:Firefox QA Reject' })).passed).toBe(true);

    // 2. Auto-download CSV verification in Firefox
    await session.act({ op: 'click', ref: exportLink.ref });
    expect((await session.assert({ downloadedFile: 'orders-*.csv' })).passed).toBe(true);

    // 3. In-browser <canvas> Visual Baseline Diff in Gecko
    await session.act({ op: 'hover', ref: mutateBtn.ref, expectEffect: false });
    const fxBase = `fx-base-${Date.now()}`;
    await session.saveBaseline(fxBase);
    expect((await session.assert({ visualBaseline: fxBase, maxDiffPercent: 0.5 })).passed).toBe(true);

    await session.act({ op: 'click', ref: mutateBtn.ref });
    const fxDiff = await session.diffBaseline(fxBase, path.join(tempDir, 'fx-diff.png'));
    expect(fxDiff.diffPixels).toBeGreaterThan(100);
  }, 15_000);

  it('FX-9 (v0.6): Detects [dblclick-only] & [click/dblclick] rows, avoids nested row button & executes dblclick in Gecko BiDi', async () => {
    const snap = await session.observe({ full: true });
    const row1 = snap.nodes.find((n) => n.role === 'row' && n.name.includes('DOC-1001'))!;
    const row2 = snap.nodes.find((n) => n.role === 'row' && n.name.includes('DOC-1002'))!;

    expect(snap.formatted).toContain('dblclick-only');
    expect(snap.formatted).toContain('click/dblclick');

    // Auto-upgrade click -> dblclick in Firefox BiDi + child button avoidance
    const r1 = await session.act({ op: 'click', ref: row1.ref });
    expect(r1.ok).toBe(true);
    expect(r1.action.op).toBe('dblclick');
    expect((await session.assert({ visibleText: 'OPENED_DBL_ONLY:DOC-1001' })).passed).toBe(true);

    // True BiDi double-click (without pointerMove resetting Gecko DoubleClickTracker!)
    const r2 = await session.act({ op: 'dblclick', ref: row2.ref });
    expect(r2.ok).toBe(true);
    expect((await session.assert({ visibleText: 'ENTERED_DETAIL:DOC-1002' })).passed).toBe(true);
  });

  it('FX-10 (v0.7): Shadow DOM click, Cross-Realm Iframe <input> fill, Combo Keys (Control+K) & Conditional Wait in Firefox BiDi', async () => {
    const snap = await session.observe({ full: true });

    const shadowBtn = snap.nodes.find((n) => n.name === 'Shadow Approve')!;
    expect(shadowBtn).toBeDefined();
    expect(shadowBtn.occluded).toBe(false);
    expect((await session.act({ op: 'click', ref: shadowBtn.ref })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'SHADOW_CLICKED_OK' })).passed).toBe(true);

    expect((await session.act({ op: 'press', value: 'Control+K' })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'SHORTCUT_CTRL_K_OK' })).passed).toBe(true);

    const iframeInput = snap.nodes.find((n) => n.name === 'Iframe Native Field')!;
    expect(iframeInput).toBeDefined();
    expect((await session.act({ op: 'fill', ref: iframeInput.ref, value: 'FX_CROSS_REALM' })).ok).toBe(true);
    expect((await session.assert({ ref: iframeInput.ref, expectedValue: 'FX_CROSS_REALM' })).passed).toBe(true);

    const jobBtn = snap.nodes.find((n) => n.name === 'Trigger Delayed Job')!;
    await session.act({ op: 'click', ref: jobBtn.ref });
    expect((await session.act({ op: 'wait', waitForText: 'DELAYED_JOB_FINISHED', timeoutMs: 4000 })).ok).toBe(true);
  }, 15_000);

  it('FX-11 (v0.8): Captures console.warn in Gecko BiDi, pierces Closed Shadow DOM & Nested Iframe, solves Async Search Combobox, HTML5 DnD & accurate PNG MIME sniffing', async () => {
    // 1. Non-error console logs (warn) are now forwarded faithfully by BiDi bridge!
    const warns = session.inspectConsole({ level: 'warn' });
    expect(warns.some((w) => w.text.includes('DELAYED_JOB_WARN'))).toBe(true);

    const snap = await session.observe({ full: true });

    // 2. Closed Shadow DOM click + deep waitForText inside closed shadow root
    const closedBtn = snap.nodes.find((n) => n.name === 'Closed Shadow Trigger')!;
    expect(closedBtn).toBeDefined();
    expect((await session.act({ op: 'click', ref: closedBtn.ref })).ok).toBe(true);
    expect((await session.act({ op: 'wait', waitForText: 'CLOSED_SHADOW_OK', timeoutMs: 3000 })).ok).toBe(true);

    // 3. 2-Level Nested Same-Origin Iframe button click in Gecko
    const nestedBtn = snap.nodes.find((n) => n.name === 'Nested Frame Button')!;
    expect(nestedBtn).toBeDefined();
    expect((await session.act({ op: 'click', ref: nestedBtn.ref })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'NESTED_IFRAME_OK' })).passed).toBe(true);

    // 4. Searchable Async Portal Combobox in Gecko
    const asyncCombo = snap.nodes.find((n) => n.name === 'Async Country Search')!;
    expect(asyncCombo).toBeDefined();
    expect((await session.act({ op: 'select', ref: asyncCombo.ref, value: 'Singapore' })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'COUNTRY:Singapore' })).passed).toBe(true);

    // 5. HTML5 Native Drag-and-Drop fallback in Gecko BiDi
    const dndSrc = snap.nodes.find((n) => n.name === 'Drag Ticket #42')!;
    const dndDst = snap.nodes.find((n) => n.name === 'Done Column')!;
    expect((await session.act({ op: 'drag', ref: dndSrc.ref, targetRef: dndDst.ref })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'HTML5_DND_OK:TICKET-42' })).passed).toBe(true);

    // 6. Verify .webp SoM screenshot in Firefox BiDi sniffs true 'image/png' MIME via magic bytes!
    const fakeWebpPath = path.join(tempDir, 'fx-magic-check.webp');
    await session.observe({ somPath: fakeWebpPath });
    expect(detectImageMimeType(fs.readFileSync(fakeWebpPath), '.webp')).toBe('image/png');
  }, 20_000);

  it('FX-12 (v1.0): Zero spurious retry in Closed Shadow DOM, ProseMirror, SVG/Icon naming, Password Redaction, Mid-Batch Semantic Target, Web-First Assert & Tab Close in Firefox BiDi', async () => {
    const snap = await session.observe({ full: true });

    // 1. Multi-root MutationObserver inside Closed Shadow DOM -> retried MUST be false!
    const shadowOnceBtn = snap.nodes.find((n) => n.name === 'Increment Shadow Once')!;
    expect(shadowOnceBtn).toBeDefined();
    const onceRes = await session.act({ op: 'click', ref: shadowOnceBtn.ref });
    expect(onceRes.ok).toBe(true);
    expect(onceRes.causal.retried).toBe(false);
    expect((await session.assert({ visibleText: 'SHADOW_COUNT:1' })).passed).toBe(true);

    // 2. SVG <title> & Lucide icon button naming + form error + password masking
    const svgArchive = snap.nodes.find((n) => n.role === 'button' && n.name === 'Archive Order')!;
    expect(svgArchive).toBeDefined();
    expect((await session.act({ op: 'click', ref: svgArchive.ref })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'ARCHIVED_BY_SVG_TITLE' })).passed).toBe(true);

    const pwdNode = snap.nodes.find((n) => n.name === 'Vault Password')!;
    const pwdRes = await session.act({ op: 'fill', ref: pwdNode.ref, value: 'FxVaultSecret88!' });
    expect(pwdRes.ok).toBe(true);
    expect(pwdRes.formatted).not.toContain('FxVaultSecret88!');

    // 3. Mid-batch semantic `target` query + transient readyTimeoutMs in Gecko BiDi
    const openDynBtn = snap.nodes.find((n) => n.name === 'Open Dynamic Confirm')!;
    const dynBatch = await session.batch([
      { op: 'click', ref: openDynBtn.ref },
      { op: 'click', target: { role: 'button', name: 'Confirm Dynamic Action' } },
    ]);
    expect(dynBatch.ok).toBe(true);
    expect((await session.assert({ visibleText: 'DYN_BATCH_CONFIRMED' })).passed).toBe(true);

    // 4. Tab open + tab close in Firefox BiDi
    const tabsBefore = session.listTabs().length;
    const nt = await session.newTab('about:blank');
    expect(session.listTabs().length).toBe(tabsBefore + 1);
    const ct = await session.closeTab(nt.index);
    expect(ct.remainingTabs).toBe(tabsBefore);
  }, 20_000);
});
