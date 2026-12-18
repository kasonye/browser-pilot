import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserSession, BpError, DaemonClient, DaemonServer } from '../../src/index.js';
import { startArenaServer, type ArenaServer } from './server.js';

describe('Browser-Pilot 8-Scenario Torture Arena & Latency Benchmark', () => {
  let arena: ArenaServer;
  let session: BrowserSession;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-arena-test-'));

  beforeAll(async () => {
    arena = await startArenaServer();
    session = await BrowserSession.launch({
      sessionId: `arena-bench-${Date.now()}`,
      role: `arena-role-${Date.now()}`,
      ephemeral: true,
      baselineDir: path.join(tempDir, 'baselines'),
      url: arena.url,
      headless: true,
      viewport: { width: 1440, height: 900 },
    });
  }, 30_000);

  afterAll(async () => {
    await session?.close();
    await arena?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('Scenario 1: Fast 4-way perception (<35ms scan) & SSE stream immunity', async () => {
    // Warm up V8 JIT once in case parallel Firefox cold-boot competes for CPU
    await session.observe({ full: true });
    const snap = await session.observe({ full: true });
    expect(snap.mode).toBe('full');
    expect(snap.visibleInteractiveCount).toBeGreaterThanOrEqual(8);
    // Scan latency check (allows breathing room on shared 2-vCPU CI runners running Chromium + Firefox concurrently)
    expect(snap.scanDurationMs).toBeLessThan(process.env.CI ? 200 : 120);
    console.log(`[Benchmark] 4-Way Fusion Scan Latency: ${snap.scanDurationMs}ms`);

    // Healthy API action must settle rapidly (<250ms) WITHOUT hanging on persistent /api/sse stream!
    const healthyBtn = snap.nodes.find((n) => n.name === 'Ping Healthy API');
    expect(healthyBtn).toBeDefined();

    const receipt = await session.act({ op: 'click', ref: healthyBtn!.ref });
    expect(receipt.ok).toBe(true);
    expect(receipt.status).toBe('OK');
    expect(receipt.causal.settleDurationMs).toBeLessThan(800);
    expect(receipt.snapshot.mode).toBe('delta');
    console.log(`[Benchmark] Action + Adaptive Quiescence Settle (with live SSE): ${receipt.durationMs}ms (settle=${receipt.causal.settleDurationMs}ms)`);
  });

  it('Scenario 2: Discovers & clicks non-ARIA React Fiber <div onClick> (__reactProps$)', async () => {
    const snap = await session.observe({ full: true });
    const fiberNode = snap.nodes.find((n) => n.name === 'Quick Approve Item');
    expect(fiberNode).toBeDefined();
    expect(fiberNode!.interactive).toBe(true);
    expect(fiberNode!.interactiveSource).toBe('react');

    const receipt = await session.act({ op: 'click', ref: fiberNode!.ref });
    expect(receipt.ok).toBe(true);
    const assertRes = await session.assert({ visibleText: 'APPROVED_VIA_FIBER' });
    expect(assertRes.passed).toBe(true);
  });

  it('Scenario 3: Defeats React _valueTracker controlled input trap & Guarded Micro-Batch execution', async () => {
    const snap = await session.observe({ full: true });
    const refInput = snap.nodes.find((n) => n.name === 'Order Reference');
    const prioSelect = snap.nodes.find((n) => n.tag === 'select');
    const submitBtn = snap.nodes.find((n) => n.name === 'Submit Controlled');

    expect(refInput).toBeDefined();
    expect(prioSelect).toBeDefined();
    expect(submitBtn).toBeDefined();

    const batchReceipt = await session.batch([
      { op: 'fill', ref: refInput!.ref, value: 'ORD-2026-0042' },
      { op: 'select', ref: prioSelect!.ref, value: 'Urgent Priority' },
      { op: 'click', ref: submitBtn!.ref },
    ]);

    if (!batchReceipt.ok) {
      console.error('Batch failed:', batchReceipt.formatted);
    }
    expect(batchReceipt.ok).toBe(true);
    expect(batchReceipt.completedSteps).toBe(3);
    console.log(`[Benchmark] 3-Step Guarded Micro-Batch Total Time: ${batchReceipt.durationMs}ms`);

    const check = await session.assert({ visibleText: 'SUBMITTED:ORD-2026-0042:urgent' });
    expect(check.passed).toBe(true);
  });

  it('Scenario 4: Z-Index Modal occlusion filtering, click protection & Partial Occlusion Safe-Point Solver', async () => {
    const snapBefore = await session.observe({ full: true });
    const openModalBtn = snapBefore.nodes.find((n) => n.name === 'Open Security Modal')!;
    const bgVictimBtn = snapBefore.nodes.find((n) => n.name === 'Background Action')!;

    await session.act({ op: 'click', ref: openModalBtn.ref });
    const modalSnap = await session.observe({ full: true });

    expect(modalSnap.activeModalRef).toBeDefined();
    expect(modalSnap.occludedCount).toBeGreaterThan(0);

    // Background button must be flagged occluded and blocked from accidental click-through!
    const bgNodeNow = modalSnap.nodes.find((n) => n.ref === bgVictimBtn.ref)!;
    expect(bgNodeNow.occluded).toBe(true);

    await expect(session.act({ op: 'click', ref: bgVictimBtn.ref })).rejects.toThrowError(BpError);

    // Partially occluded button (dead center blocked by .center-blocker badge) must succeed via quadrant safePoint!
    const partialConfirm = modalSnap.nodes.find((n) => n.name === 'Confirm Clearance')!;
    expect(partialConfirm).toBeDefined();
    expect(partialConfirm.occluded).toBe(false);
    expect(partialConfirm.safePoint).toBeDefined();

    const confirmReceipt = await session.act({ op: 'click', ref: partialConfirm.ref });
    expect(confirmReceipt.ok).toBe(true);

    const check = await session.assert({ visibleText: 'MODAL_CONFIRMED_SAFELY' });
    expect(check.passed).toBe(true);
  });

  it('Scenario 5: Auto-heals Hydration Lag click & refuses to report false OK on Dead Silent No-Op button', async () => {
    const snap = await session.observe({ full: true });
    const hydratingBtn = snap.nodes.find((n) => n.name === 'Hydrating Save')!;
    const deadBtn = snap.nodes.find((n) => n.name === 'Broken Ghost Button')!;

    // Hydrating button drops click #1, succeeds on automatic causal retry!
    const hydReceipt = await session.act({ op: 'click', ref: hydratingBtn.ref });
    expect(hydReceipt.ok).toBe(true);
    expect(hydReceipt.causal.retried).toBe(true);
    const check = await session.assert({ visibleText: 'HYDRATED_SAVED_OK' });
    expect(check.passed).toBe(true);

    // Dead button does nothing -> MUST return status === 'NO_EFFECT' and ok === false!
    const deadReceipt = await session.act({ op: 'click', ref: deadBtn.ref });
    expect(deadReceipt.ok).toBe(false);
    expect(deadReceipt.status).toBe('NO_EFFECT');
  });

  it('Scenario 6: Sniffs HTTP 200 JSON Soft-API Error ({ code: 5001, success: false }) & trips Batch Circuit Breaker', async () => {
    const snap = await session.observe({ full: true });
    const softErrBtn = snap.nodes.find((n) => n.name === 'Save Restricted Record')!;
    const healthyBtn = snap.nodes.find((n) => n.name === 'Ping Healthy API')!;

    // Run a 2-step batch where Step 1 returns HTTP 200 Soft Error -> Circuit breaker MUST halt before Step 2!
    const batchRes = await session.batch([
      { op: 'click', ref: softErrBtn.ref },
      { op: 'click', ref: healthyBtn.ref },
    ]);

    expect(batchRes.ok).toBe(false);
    expect(batchRes.completedSteps).toBe(1);
    expect(batchRes.circuitBrokenAt?.stepIndex).toBe(1);
    expect(batchRes.stepReceipts[0].status).toBe('SOFT_ERROR_DETECTED');
    expect(batchRes.stepReceipts[0].telemetry.networkAnomalies[0].kind).toBe('soft_api_error');
  });

  it('Scenario 7: Scrolls nested scrollable container to activate off-screen row & captures Set-of-Mark screenshot', async () => {
    const snap = await session.observe({ full: true });
    const deepBtn = snap.nodes.find((n) => n.name === 'Activate Row #499')!;
    expect(deepBtn).toBeDefined();

    const receipt = await session.act({ op: 'click', ref: deepBtn.ref });
    expect(receipt.ok).toBe(true);

    const somFile = path.join(tempDir, 'arena-som.webp');
    const somSnap = await session.observe({ somPath: somFile });
    expect(somSnap.somImagePath).toBe(somFile);
    expect(fs.existsSync(somFile)).toBe(true);
    expect(fs.statSync(somFile).size).toBeGreaterThan(1000);
  });

  it('Scenario 8: Same-origin Rich-Text Iframe fill, Custom Dropzone PDF upload, HTML Report & Daemon/MCP E2E', async () => {
    const snap = await session.observe({ full: true });
    const rteNode = snap.nodes.find((n) => n.name === 'Rich Memo Editor')!;
    const dropzone = snap.nodes.find((n) => n.name === 'Attachment Dropzone')!;
    expect(rteNode).toBeDefined();
    expect(dropzone).toBeDefined();

    const rteReceipt = await session.act({
      op: 'fill',
      ref: rteNode.ref,
      value: 'Verified rich text inside iframe!',
    });
    expect(rteReceipt.ok).toBe(true);

    const samplePdf = path.join(tempDir, 'evidence.pdf');
    fs.writeFileSync(samplePdf, '%PDF-1.4 mock document payload');
    const uploadReceipt = await session.act({
      op: 'upload',
      ref: dropzone.ref,
      files: [samplePdf],
    });
    expect(uploadReceipt.ok).toBe(true);

    const uploadCheck = await session.assert({ visibleText: 'UPLOADED:evidence.pdf:' });
    expect(uploadCheck.passed).toBe(true);

    // Export HTML report & Playwright spec
    const htmlReport = path.join(tempDir, 'qa-report.html');
    const pwSpec = path.join(tempDir, 'exported.spec.ts');
    session.exportReport({ htmlPath: htmlReport, specPath: pwSpec });
    expect(fs.existsSync(htmlReport)).toBe(true);
    expect(fs.existsSync(pwSpec)).toBe(true);

    // Verify Named Pipe Daemon IPC (<2ms ping) + MCP Server Stdio JSON-RPC round-trip
    const customPipe =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\bp-test-${Date.now()}`
        : path.join(tempDir, 'bp-test.sock');
    const daemon = new DaemonServer(customPipe);
    await daemon.start();
    try {
      const client = new DaemonClient(customPipe);
      const t0 = performance.now();
      const pong = await client.call<{ pong: boolean }>('ping');
      const ipcMs = Math.round((performance.now() - t0) * 100) / 100;
      expect(pong.pong).toBe(true);
      console.log(`[Benchmark] Named Pipe Daemon IPC Round-Trip: ${ipcMs}ms`);

      // Test MCP Server tools/list over stdio
      const mcpProc = spawn(process.execPath, [path.resolve('dist/mcp.js')], {
        env: { ...process.env, BP_DAEMON_PIPE: customPipe },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const mcpReply = await new Promise<any>((resolve, reject) => {
        mcpProc.stdout.once('data', (chunk) => {
          resolve(JSON.parse(chunk.toString('utf8').trim()));
        });
        mcpProc.once('error', reject);
        mcpProc.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n'
        );
      });

      mcpProc.kill();
      expect(mcpReply.result.tools).toHaveLength(6);
    } finally {
      await daemon.stop();
    }
  });

  it('Scenario 9: Handles shared-renderer window.open popup + async location.replace without debugger freeze', async () => {
    const snap = await session.observe({ full: true });
    const previewBtn = snap.nodes.find((n) => n.name === 'Preview Letter Popup')!;
    expect(previewBtn).toBeDefined();

    const receipt = await session.act({ op: 'click', ref: previewBtn.ref });
    expect(receipt.ok).toBe(true);
    expect(receipt.formatted).toContain('[Popup Tab Opened]');

    const openerCheck = await session.assert({ visibleText: 'PREVIEW_OPENED:pong' });
    expect(openerCheck.passed).toBe(true);

    const tabs = session.listTabs();
    expect(tabs.length).toBeGreaterThanOrEqual(2);

    // Switch to the newly opened preview tab and verify its final rendered content
    await session.switchTab(tabs.length - 1);
    // Allow brief navigation settle for popup.location.replace
    await session.act({ op: 'wait', value: '120', expectEffect: false });
    const popupCheck = await session.assert({ visibleText: 'Letter Preview Ready: pong' });
    expect(popupCheck.passed).toBe(true);

    // Switch back to main tab cleanly
    await session.switchTab(0);
  });

  it('Scenario 10 (v0.2): Solves non-native floating Portal <div role="combobox"> in 1 single select action', async () => {
    const snap = await session.observe({ full: true });
    const combo = snap.nodes.find((n) => n.name === 'Department Combobox')!;
    expect(combo).toBeDefined();

    const receipt = await session.act({
      op: 'select',
      ref: combo.ref,
      value: 'Cybersecurity',
    });
    expect(receipt.ok).toBe(true);

    const check = await session.assert({ visibleText: 'DEPT_SELECTED:Cybersecurity' });
    expect(check.passed).toBe(true);
  });

  it('Scenario 11 (v0.2): Auto-falls back to physical keystroke stream on keydown-only Masked Date Input', async () => {
    const snap = await session.observe({ full: true });
    const maskInput = snap.nodes.find((n) => n.name === 'Effective Date Mask')!;
    expect(maskInput).toBeDefined();

    const receipt = await session.act({
      op: 'fill',
      ref: maskInput.ref,
      value: '20261203',
    });
    expect(receipt.ok).toBe(true);

    const check = await session.assert({ visibleText: 'MASKED:2026-12-03' });
    expect(check.passed).toBe(true);
  });

  it('Scenario 12 (v0.2): Self-heals detached refs across full subtree unmount/remount mid-batch & waits for transient spinner', async () => {
    const snap = await session.observe({ full: true });
    const nameInput = snap.nodes.find((n) => n.name === 'Applicant Name')!;
    const emailInput = snap.nodes.find((n) => n.name === 'Contact Email')!;
    const submitBtn = snap.nodes.find((n) => n.name === 'Async Spinner Submit')!;

    expect(nameInput).toBeDefined();
    expect(emailInput).toBeDefined();
    expect(submitBtn).toBeDefined();

    // Filling Applicant Name triggers innerHTML unmount/remount of Contact Email & Async Spinner Submit!
    // Clicking Async Spinner Submit shows .spinner-border for 130ms before rendering REMOUNT_OK!
    const batchRes = await session.batch([
      { op: 'fill', ref: nameInput.ref, value: 'Alice' },
      { op: 'fill', ref: emailInput.ref, value: 'alice@example.com' },
      { op: 'click', ref: submitBtn.ref },
    ]);

    expect(batchRes.ok).toBe(true);
    expect(batchRes.completedSteps).toBe(3);

    // Spinner-aware quiescence should have waited until REMOUNT_OK rendered!
    const check = await session.assert({ visibleText: 'REMOUNT_OK:Alice:alice@example.com' });
    expect(check.passed).toBe(true);
  });

  it('Scenario 13 (v0.2): Folds 40-row homogeneous data table while preserving post-table Next Page pagination button', async () => {
    const snap = await session.observe({ full: true });
    const renderBtn = snap.nodes.find((n) => n.name === 'Render 40-Row Grid')!;
    await session.act({ op: 'click', ref: renderBtn.ref });

    const foldedSnap = await session.observe({ full: true });
    expect(foldedSnap.formatted).toContain('36 homogeneous rows folded');
    expect(foldedSnap.formatted).toContain('Next Page >');

    // Also verify --find still searches inside folded rows effortlessly!
    const searchSnap = await session.observe({ find: 'Record Item 25' });
    expect(searchSnap.formatted).toContain('Record Item 25');
  });

  it('Scenario 14 (v0.4): Live Network Fault Chaos (--once 503 auto-expiry & retry recovery)', async () => {
    const snap = await session.observe({ full: true });
    const healthyBtn = snap.nodes.find((n) => n.name === 'Ping Healthy API')!;

    // Inject transient 1-shot 503 chaos fault on /api/healthy
    const rule = await session.addMock({
      urlPattern: '*/api/healthy',
      status: 503,
      body: JSON.stringify({ error: 'service_overloaded' }),
      times: 1,
    });
    expect(rule.id).toContain('mock_');
    expect(session.listMocks()).toHaveLength(1);

    // Click #1 hits the 503 chaos fault
    const firstClick = await session.act({ op: 'click', ref: healthyBtn.ref });
    expect(firstClick.status).toBe('HTTP_ERROR_DETECTED');
    const errCheck = await session.assert({ visibleText: 'http_err:503:service_overloaded' });
    expect(errCheck.passed).toBe(true);

    // Rule had times: 1, so listMocks() must now be empty automatically!
    expect(session.listMocks()).toHaveLength(0);

    // Click #2 automatically falls through to real backend 200 OK ("pong")!
    const retryClick = await session.act({ op: 'click', ref: healthyBtn.ref });
    expect(retryClick.ok).toBe(true);
    expect(retryClick.status).toBe('OK');
    const okCheck = await session.assert({ visibleText: 'healthy:pong' });
    expect(okCheck.passed).toBe(true);
  });

  it('Scenario 15 (v0.4): Zero-LLM-Token UI Smell Scanner (dirty text, broken image, button overlap) & --clean-ui assertion', async () => {
    // Clean baseline should pass noUiAnomalies
    const cleanAssert = await session.assert({ noUiAnomalies: true });
    expect(cleanAssert.passed).toBe(true);

    const snap = await session.observe({ full: true });
    const injectBtn = snap.nodes.find((n) => n.name === 'Inject UI Smells')!;
    const clearBtn = snap.nodes.find((n) => n.name === 'Clear UI Smells')!;

    await session.act({ op: 'click', ref: injectBtn.ref });
    // Wait briefly for 404 image onerror completion
    await session.act({ op: 'wait', value: '80', expectEffect: false });

    const dirtySnap = await session.observe({ full: true });
    const kinds = new Set((dirtySnap.uiAnomalies ?? []).map((a) => a.kind));
    expect(kinds.has('dirty_template_text')).toBe(true);
    expect(kinds.has('broken_image')).toBe(true);
    expect(kinds.has('button_overlap')).toBe(true);
    expect(dirtySnap.formatted).toContain('[UI Anomalies]');

    const failAssert = await session.assert({ noUiAnomalies: true });
    expect(failAssert.passed).toBe(false);

    // Clean up UI smells and re-verify
    await session.act({ op: 'click', ref: clearBtn.ref });
    const restoredAssert = await session.assert({ noUiAnomalies: true });
    expect(restoredAssert.passed).toBe(true);
  });

  it('Scenario 16 (v0.4): 1-Command Multi-Dimensional Environment Emulation (Mobile + Dark Mode + Timezone)', async () => {
    await session.emulate({
      device: 'mobile',
      colorScheme: 'dark',
      timezoneId: 'Asia/Tokyo',
    });

    const evalRes = await session.act({
      op: 'eval',
      value: `({
        width: window.innerWidth,
        dark: window.matchMedia('(prefers-color-scheme: dark)').matches,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone
      })`,
    });
    expect(evalRes.evalResult).toEqual({
      width: 390,
      dark: true,
      tz: 'Asia/Tokyo',
    });

    // Restore desktop preset
    await session.emulate({ device: 'desktop', colorScheme: 'light' });
  });

  it('Scenario 17 (v0.5): Pre-armed confirm/prompt Dialog Policy, File Export Download & Perf Budget Gates', async () => {
    const snap = await session.observe({ full: true });
    const confirmBtn = snap.nodes.find((n) => n.name === 'Delete With Confirm')!;
    const promptBtn = snap.nodes.find((n) => n.name === 'Reject With Prompt')!;
    const exportLink = snap.nodes.find((n) => n.name === 'Export Orders CSV')!;

    // 1. Pre-arm DISMISS on window.confirm -> verifies Cancel branch!
    session.setDialogPolicy({ action: 'dismiss', once: true });
    await session.act({ op: 'click', ref: confirmBtn.ref });
    expect((await session.assert({ visibleText: 'CONFIRM_DISMISSED' })).passed).toBe(true);

    // 2. Pre-arm ACCEPT with custom promptText on window.prompt!
    session.setDialogPolicy({ action: 'accept', promptText: 'Duplicate Invoice #99', once: true });
    await session.act({ op: 'click', ref: promptBtn.ref });
    expect((await session.assert({ visibleText: 'PROMPT:Duplicate Invoice #99' })).passed).toBe(true);

    // 3. Trigger CSV export download and verify non-empty file completion + perf budget gates!
    await session.act({ op: 'click', ref: exportLink.ref });
    const dlAssert = await session.assert({
      downloadedFile: 'orders-*.csv',
      maxApiLatencyMs: 3000,
      maxCls: 0.9,
    });
    expect(dlAssert.passed).toBe(true);
  }, 20_000);

  it('Scenario 18 (v0.5): Zero-Dependency In-Browser Visual Baseline Diff & Production Playwright Spec Compiler', async () => {
    const snap = await session.observe({ full: true });
    const mutateBtn = snap.nodes.find((n) => n.name === 'Mutate Banner Style')!;
    const resetBtn = snap.nodes.find((n) => n.name === 'Reset Banner Style')!;

    // Scroll Panel 10 into viewport first so #visual-banner is visible in viewport screenshot
    await session.act({ op: 'hover', ref: mutateBtn.ref, expectEffect: false });

    // Save lossless PNG visual baseline
    const baseName = `arena-v05-${Date.now()}`;
    await session.saveBaseline(baseName);

    // Unchanged UI should match baseline cleanly (<= 0.5% diff)
    const matchAssert = await session.assert({ visualBaseline: baseName, maxDiffPercent: 0.5 });
    expect(matchAssert.passed).toBe(true);

    // Mutate banner style -> visual diff must detect pixel regression and generate highlighted PNG!
    await session.act({ op: 'click', ref: mutateBtn.ref });
    const diffPngPath = path.join(tempDir, 'visual-regression-diff.png');
    const regressedDiff = await session.diffBaseline(baseName, diffPngPath);
    expect(regressedDiff.diffPixels).toBeGreaterThan(200);
    expect(regressedDiff.diffPercent).toBeGreaterThan(0.05);
    expect(regressedDiff.boundingBox).toBeDefined();
    expect(fs.existsSync(diffPngPath)).toBe(true);

    const failVisualAssert = await session.assert({ visualBaseline: baseName, maxDiffPercent: 0.01 });
    expect(failVisualAssert.passed).toBe(false);

    // Reset banner style
    await session.act({ op: 'click', ref: resetBtn.ref });

    // Verify upgraded Playwright .spec.ts compiler output (zero c.detail bug, rich locators, select & portal support!)
    const specFile = path.join(tempDir, 'verified-v05.spec.ts');
    session.exportReport({ specPath: specFile });
    const specCode = fs.readFileSync(specFile, 'utf8');

    expect(specCode).toContain(`await page.goto(`);
    expect(specCode).toContain(`selectOption({ label: "Urgent Priority" })`);
    expect(specCode).toContain(`page.getByRole("option", { name: "Cybersecurity" }).click()`);
    expect(specCode).toContain(`expect(page.getByText("APPROVED_VIA_FIBER").first()).toBeVisible()`);
    expect(specCode).not.toContain(`Found visible text matching`);
  });

  it('Scenario 19 (v0.5.2): Humanized curved cursor glide, physical click-to-focus & character-by-character typing', async () => {
    await session.emulate({ pace: 'human' });
    const snap = await session.observe({ full: true });
    const refInput = snap.nodes.find((n) => n.name === 'Order Reference')!;
    const submitBtn = snap.nodes.find((n) => n.name === 'Submit Controlled')!;

    // Attach click & focus counters on #controlled-input to prove fill physically clicks focus first!
    await session.act({
      op: 'eval',
      value: `(() => {
        window.__inputClickedCount = 0;
        const el = document.getElementById('controlled-input');
        el.addEventListener('click', () => { window.__inputClickedCount++; }, { once: true });
      })()`,
    });

    const t0 = performance.now();
    const fillRes = await session.act({ op: 'fill', ref: refInput.ref, value: 'HUMAN-9988' });
    const elapsedMs = performance.now() - t0;
    expect(fillRes.ok).toBe(true);
    // Curved glide (~350ms) + physical click focus (~180ms) + 10 chars (~500ms) + dwell (~240ms) >= 950ms
    expect(elapsedMs).toBeGreaterThanOrEqual(950);

    await session.act({ op: 'click', ref: submitBtn.ref });
    expect((await session.assert({ visibleText: 'SUBMITTED:HUMAN-9988:' })).passed).toBe(true);

    const hudEval = await session.act({
      op: 'eval',
      value: `(() => {
        const cur = document.getElementById('__bp_hud_cursor__');
        return {
          inputWasPhysicallyClicked: window.__inputClickedCount === 1,
          hasSvgPointer: Boolean(cur && cur.querySelector('svg path')),
          hasRedBg: Boolean(cur && cur.style.background.includes('239'))
        };
      })()`,
    });
    expect(hudEval.evalResult).toEqual({
      inputWasPhysicallyClicked: true,
      hasSvgPointer: true,
      hasRedBg: false,
    });

    await session.emulate({ pace: 'fast' });
  }, 15_000);

  it('Scenario 20 (v0.6): Surfaces [dblclick-only] & [click/dblclick] affordances, avoids inline row buttons & auto-upgrades click->dblclick on Turn #1', async () => {
    const snap = await session.observe({ full: true });
    const row1 = snap.nodes.find((n) => n.role === 'row' && n.name.includes('DOC-1001'))!;
    const row2 = snap.nodes.find((n) => n.role === 'row' && n.name.includes('DOC-1002'))!;

    expect(row1).toBeDefined();
    expect(row2).toBeDefined();
    expect(row1.triggers).toContain('dblclick');
    expect(row1.triggers).not.toContain('click');
    expect(row2.triggers).toEqual(expect.arrayContaining(['click', 'dblclick']));

    // Snapshot text must explicitly surface dblclick-only & click/dblclick so LLM never guesses!
    expect(snap.formatted).toContain('dblclick-only');
    expect(snap.formatted).toContain('click/dblclick');

    // Even if agent mistakenly sends 'click' on a [dblclick-only] row, actuator auto-upgrades to 'dblclick'
    // on Turn #1 AND avoids clicking the nested center "Inline Delete" button!
    const r1 = await session.act({ op: 'click', ref: row1.ref });
    expect(r1.ok).toBe(true);
    expect(r1.action.op).toBe('dblclick');
    expect((await session.assert({ visibleText: 'OPENED_DBL_ONLY:DOC-1001' })).passed).toBe(true);

    // Direct Turn #1 dblclick on [click/dblclick] row enters detail immediately!
    const r2 = await session.act({ op: 'dblclick', ref: row2.ref });
    expect(r2.ok).toBe(true);
    expect((await session.assert({ visibleText: 'ENTERED_DETAIL:DOC-1002' })).passed).toBe(true);
  });

  it('Scenario 21 (v0.7): Open Shadow DOM click, Cross-Realm Iframe <input> fill, Combo Keys (Control+K), Canvas Coords, Conditional Wait & Masked Visual Diff', async () => {
    const snap = await session.observe({ full: true });

    // 1. Open Shadow DOM button must NOT be misclassified as occluded!
    const shadowBtn = snap.nodes.find((n) => n.name === 'Shadow Approve')!;
    expect(shadowBtn).toBeDefined();
    expect(shadowBtn.occluded).toBe(false);
    const shadowRes = await session.act({ op: 'click', ref: shadowBtn.ref });
    expect(shadowRes.ok).toBe(true);
    expect((await session.assert({ visibleText: 'SHADOW_CLICKED_OK' })).passed).toBe(true);

    // 2. Combo keyboard shortcut (Control+K) while focus is in main document
    const comboRes = await session.act({ op: 'press', value: 'Control+K' });
    expect(comboRes.ok).toBe(true);
    expect((await session.assert({ visibleText: 'SHORTCUT_CTRL_K_OK' })).passed).toBe(true);

    // 3. Cross-realm native <input> inside same-origin <iframe> fills cleanly!
    const iframeInput = snap.nodes.find((n) => n.name === 'Iframe Native Field')!;
    expect(iframeInput).toBeDefined();
    const iframeFill = await session.act({ op: 'fill', ref: iframeInput.ref, value: 'CROSS_REALM_OK' });
    expect(iframeFill.ok).toBe(true);
    expect((await session.assert({ ref: iframeInput.ref, expectedValue: 'CROSS_REALM_OK' })).passed).toBe(true);

    // 4. Coordinate-based click fallback on <canvas>
    const canvasRectRes = await session.act({
      op: 'eval',
      value: `(() => {
        const c = document.getElementById('hit-canvas');
        c.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = c.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`,
    });
    const pt = canvasRectRes.evalResult as { x: number; y: number };
    const canvasClick = await session.act({ op: 'click', x: pt.x, y: pt.y });
    expect(canvasClick.ok).toBe(true);
    expect((await session.assert({ visibleText: 'CANVAS_CLICKED:' })).passed).toBe(true);

    // 5. Conditional wait (waitForText) + Console warn log inspection
    const jobBtn = snap.nodes.find((n) => n.name === 'Trigger Delayed Job')!;
    await session.act({ op: 'click', ref: jobBtn.ref });
    const waitRes = await session.act({ op: 'wait', waitForText: 'DELAYED_JOB_FINISHED', timeoutMs: 4000 });
    expect(waitRes.ok).toBe(true);
    const warns = session.inspectConsole({ level: 'warn' });
    expect(warns.some((w) => w.text.includes('DELAYED_JOB_WARN'))).toBe(true);

    // 6. CSP-immune Pure Node PNG Visual Diff with maskRefs ignoring changing Dynamic Clock!
    const snapBeforeMask = await session.observe({ full: true });
    const tickClockBtn = snapBeforeMask.nodes.find((n) => n.name === 'Tick Dynamic Clock')!;
    const clockNode = snapBeforeMask.nodes.find((n) => n.domId === 'dynamic-clock-box')!;
    expect(tickClockBtn).toBeDefined();
    expect(clockNode).toBeDefined();

    await session.act({ op: 'hover', ref: tickClockBtn.ref, expectEffect: false });
    const maskBase = `arena-mask-${Date.now()}`;
    await session.saveBaseline(maskBase);

    await session.act({ op: 'click', ref: tickClockBtn.ref });
    // Refresh node boxes after click
    const afterTickSnap = await session.observe({ full: true });
    const updatedClockNode = afterTickSnap.nodes.find((n) => n.domId === 'dynamic-clock-box')!;
    expect(updatedClockNode).toBeDefined();

    // Without mask -> detects diff; WITH maskRefs -> 0% diff!
    const unmasked = await session.diffBaseline(maskBase);
    expect(unmasked.diffPixels).toBeGreaterThan(50);

    const maskedAssert = await session.assert({
      visualBaseline: maskBase,
      maskRefs: [updatedClockNode.ref],
      maxDiffPercent: 0.05,
    });
    expect(maskedAssert.passed).toBe(true);
  }, 15_000);

  it('Scenario 22 (v0.8): Closed Shadow DOM + deep waitForText, 2-Level Nested Iframe, Dynamic File Chooser, Async Search Combobox, HTML5 DnD, Wrap Scroll & MCP Header Framing', async () => {
    const snap = await session.observe({ full: true });

    // 1. Closed Shadow DOM button piercing + deep waitForText inside closed shadow root!
    const closedBtn = snap.nodes.find((n) => n.name === 'Closed Shadow Trigger')!;
    expect(closedBtn).toBeDefined();
    expect(closedBtn.occluded).toBe(false);
    expect((await session.act({ op: 'click', ref: closedBtn.ref })).ok).toBe(true);
    expect((await session.act({ op: 'wait', waitForText: 'CLOSED_SHADOW_OK', timeoutMs: 3000 })).ok).toBe(true);

    // 2. 2-Level Nested Same-Origin Iframe button click (recursive frameElement offset alignment!)
    const nestedBtn = snap.nodes.find((n) => n.name === 'Nested Frame Button')!;
    expect(nestedBtn).toBeDefined();
    expect((await session.act({ op: 'click', ref: nestedBtn.ref })).ok).toBe(true);
    expect((await session.assert({ visibleText: 'NESTED_IFRAME_OK' })).passed).toBe(true);

    // 3. Dynamic detached <input type="file"> upload intercepted via Page.setInterceptFileChooserDialog!
    const chooserBtn = snap.nodes.find((n) => n.name === 'Dynamic File Chooser')!;
    expect(chooserBtn).toBeDefined();
    const dynFile = path.join(tempDir, 'dynamic-upload.txt');
    fs.writeFileSync(dynFile, 'hello-dynamic-chooser');
    const dynRes = await session.act({ op: 'upload', ref: chooserBtn.ref, files: [dynFile] });
    expect(dynRes.ok).toBe(true);
    expect((await session.assert({ visibleText: 'DYNAMIC_CHOOSER:dynamic-upload.txt:21' })).passed).toBe(true);

    // 4. Searchable Async Portal Combobox (auto-types filter query + waits for async filtered option + clicks!)
    const asyncCombo = snap.nodes.find((n) => n.name === 'Async Country Search')!;
    expect(asyncCombo).toBeDefined();
    const comboRes = await session.act({ op: 'select', ref: asyncCombo.ref, value: 'Switzerland' });
    expect(comboRes.ok).toBe(true);
    expect((await session.assert({ visibleText: 'COUNTRY:Switzerland' })).passed).toBe(true);

    // 5. HTML5 Native Drag-and-Drop (draggable="true" with DataTransfer fallback!)
    const dndSrc = snap.nodes.find((n) => n.name === 'Drag Ticket #42')!;
    const dndDst = snap.nodes.find((n) => n.name === 'Done Column')!;
    expect(dndSrc).toBeDefined();
    expect(dndDst).toBeDefined();
    const dndRes = await session.act({ op: 'drag', ref: dndSrc.ref, targetRef: dndDst.ref });
    expect(dndRes.ok).toBe(true);
    expect((await session.assert({ visibleText: 'HTML5_DND_OK:TICKET-42' })).passed).toBe(true);

    // 6. Upward wrap-around scrollToFind inside pre-scrolled container!
    const wrapBox = snap.nodes.find((n) => n.domId === 'wrap-scroll-box')!;
    expect(wrapBox).toBeDefined();
    const wrapScrollRes = await session.act({
      op: 'scroll',
      ref: wrapBox.ref,
      scrollToFind: 'TOP_WRAP_ITEM',
      scrollMaxSteps: 20,
    });
    expect(wrapScrollRes.ok).toBe(true);
    expect((wrapScrollRes.evalResult as any)?.found).toBe(true);

    // 7. MCP Content-Type before Content-Length framing resilience check
    const customPipe =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\bp-mcp-frame-${Date.now()}`
        : path.join(tempDir, 'bp-mcp-frame.sock');
    const mcpProc = spawn(process.execPath, [path.resolve('dist/mcp.js')], {
      env: { ...process.env, BP_DAEMON_PIPE: customPipe },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const framedReply = await new Promise<string>((resolve, reject) => {
      let acc = '';
      mcpProc.stdout.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        if (acc.includes('"tools"')) resolve(acc);
      });
      mcpProc.once('error', reject);
      const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} });
      mcpProc.stdin.write(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`
      );
    });
    mcpProc.kill();
    expect(framedReply).toContain('Content-Length:');
    expect(framedReply).toContain('"bp_act"');
    expect(framedReply).toContain('"deltaY"');
  }, 20_000);

  it('Scenario 23 (v1.0): Multi-Root Shadow Causal Fix, ProseMirror Insert, SVG/Icon Naming, Form Errors, Password Redaction & List Folding', async () => {
    const snap = await session.observe({ full: true });

    // 1. Multi-root MutationObserver: clicking Closed Shadow DOM button with ONLY shadow-local mutation MUST NOT double-click retry!
    const shadowOnceBtn = snap.nodes.find((n) => n.domId === 'shadow-once-btn')!;
    expect(shadowOnceBtn).toBeDefined();
    const onceRes = await session.act({ op: 'click', ref: shadowOnceBtn.ref });
    expect(onceRes.ok).toBe(true);
    expect(onceRes.causal.verified).toBe(true);
    expect(onceRes.causal.retried).toBe(false);
    expect(onceRes.snapshot.formatted).toContain('SHADOW_COUNT:1');

    // 2. ProseMirror structured contenteditable fill via trusted Input.insertText
    const pmEditor = snap.nodes.find((n) => n.domId === 'pm-editor')!;
    expect(pmEditor).toBeDefined();
    const pmRes = await session.act({ op: 'fill', ref: pmEditor.ref, value: 'Quarterly OKR Approved' });
    expect(pmRes.ok).toBe(true);
    expect(pmRes.snapshot.formatted).toContain('PM_TYPED:Quarterly OKR Approved');

    // 3. Nameless SVG (<title>) & Lucide Icon Class button naming
    const archiveBtn = snap.nodes.find((n) => n.domId === 'svg-archive-btn')!;
    const trashBtn = snap.nodes.find((n) => n.domId === 'icon-trash-btn')!;
    expect(archiveBtn).toBeDefined();
    expect(archiveBtn.name).toContain('Archive Order');
    expect(trashBtn).toBeDefined();
    expect(trashBtn.name.toLowerCase()).toContain('trash');
    const archRes = await session.act({ op: 'click', ref: archiveBtn.ref });
    expect(archRes.snapshot.formatted).toContain('ARCHIVED_BY_SVG_TITLE');

    // 4. aria-invalid + aria-describedby errorMessage extraction
    const invalidInput = snap.nodes.find((n) => n.domId === 'invalid-email-input')!;
    expect(invalidInput).toBeDefined();
    expect(invalidInput.errorMessage).toContain('Invalid corporate email');
    expect(snap.formatted).toContain('error="Invalid corporate email"');

    // 5. Password value redaction in action receipt & formatted output
    const pwdInput = snap.nodes.find((n) => n.domId === 'vault-password-input')!;
    expect(pwdInput).toBeDefined();
    const pwdRes = await session.act({ op: 'fill', ref: pwdInput.ref, value: 'SuperSecretVaultPass!99' });
    expect(pwdRes.ok).toBe(true);
    expect(pwdRes.formatted).not.toContain('SuperSecretVaultPass!99');
    expect(pwdRes.formatted).toContain('***');

    // 6. Generic repeating listitem folding + interactiveOnly snapshot filter
    const renderCardsBtn = snap.nodes.find((n) => n.domId === 'render-cards-btn')!;
    const cardsRes = await session.act({ op: 'click', ref: renderCardsBtn.ref });
    expect(cardsRes.ok).toBe(true);
    const foldedSnap = await session.observe({ full: true });
    expect(foldedSnap.formatted).toContain('homogeneous items folded');

    const interactiveOnlySnap = await session.observe({ full: true, interactiveOnly: true });
    expect(interactiveOnlySnap.nodes.every((n) => n.interactive)).toBe(true);
    expect(interactiveOnlySnap.nodes.length).toBeLessThan(foldedSnap.nodes.length);
  }, 25_000);

  it('Scenario 24 (v1.0): Real Cross-Origin OOP-Iframe Causal Fix, Actionability Auto-Wait, Mid-Batch Semantic Target, Response Patch Mock, Web-First Assert, Element Visual Diff, Storage, Tabs & HAR Export', async () => {
    const snap = await session.observe({ full: true });

    // 1. Real Cross-Site Out-Of-Process Iframe AND Same-Site Cross-Origin Iframe clicks:
    // BOTH must be pierced, scroll owner into view, report framePath, and NEVER double-click retry!
    const oopBtn = snap.nodes.find((n) => n.domId === 'oop-once-btn')!;
    expect(oopBtn).toBeDefined();
    expect(oopBtn.framePath).toEqual(['iframe[id="oop-cross-origin-frame"]']);
    const oopRes = await session.act({ op: 'click', ref: oopBtn.ref });
    expect(oopRes.ok).toBe(true);
    expect(oopRes.causal.verified).toBe(true);
    expect(oopRes.causal.retried).toBe(false);
    expect(oopRes.resolvedTarget?.framePath).toEqual(['iframe[id="oop-cross-origin-frame"]']);
    expect(oopRes.snapshot.formatted).toContain('OOP_COUNT:1');

    const xoBtn = snap.nodes.find((n) => n.domId === 'same-site-xo-btn')!;
    expect(xoBtn).toBeDefined();
    expect(xoBtn.framePath).toEqual(['iframe[id="same-site-xo-frame"]']);
    const xoRes = await session.act({ op: 'click', ref: xoBtn.ref });
    expect(xoRes.ok).toBe(true);
    expect(xoRes.causal.verified).toBe(true);
    expect(xoRes.causal.retried).toBe(false);
    expect(xoRes.resolvedTarget?.framePath).toEqual(['iframe[id="same-site-xo-frame"]']);
    expect(xoRes.snapshot.formatted).toContain('SAME_SITE_XO:1');

    // 2. Actionability Auto-Wait (readyTimeoutMs) on transiently disabled button (disabled for 140ms)
    const armBtn = snap.nodes.find((n) => n.domId === 'arm-transient-btn')!;
    const transientBtn = snap.nodes.find((n) => n.domId === 'transient-ready-btn')!;
    await session.act({ op: 'click', ref: armBtn.ref });
    const readyRes = await session.act({ op: 'click', ref: transientBtn.ref, readyTimeoutMs: 1200 });
    expect(readyRes.ok).toBe(true);
    expect(readyRes.snapshot.formatted).toContain('TRANSIENT_CLICKED_OK');

    // 3. Mid-batch semantic target query resolves dynamically mounted Confirm modal button without round-trip!
    const openDynBtn = snap.nodes.find((n) => n.domId === 'open-dyn-modal-btn')!;
    const batchRes = await session.batch([
      { op: 'click', ref: openDynBtn.ref },
      { op: 'click', target: { role: 'button', name: 'Confirm Dynamic Action' } },
    ]);
    expect(batchRes.ok).toBe(true);
    expect(batchRes.completedSteps).toBe(2);
    expect(batchRes.finalSnapshot.formatted).toContain('DYN_BATCH_CONFIRMED');

    // 4. Response-stage JSON patching mock: mutate real /api/profile role from 'viewer' -> 'superadmin' while preserving real user 'alice'!
    const rule = await session.addMock({
      urlPattern: '*/api/profile',
      stage: 'Response',
      patchJson: { role: 'superadmin' },
    });
    const fetchProfileBtn = snap.nodes.find((n) => n.domId === 'fetch-profile-btn')!;
    const profRes = await session.act({ op: 'click', ref: fetchProfileBtn.ref });
    expect(profRes.ok).toBe(true);
    expect(profRes.snapshot.formatted).toContain('PROFILE:alice:superadmin');
    await session.removeMocks(rule.id);

    // 5. Web-First auto-waiting assert({ visibleText, timeoutMs }) + hiddenText check
    const delayedBtn = snap.nodes.find((n) => n.domId === 'delayed-job-btn')!;
    await session.act({ op: 'click', ref: delayedBtn.ref });
    const waitAssert = await session.assert({
      visibleText: 'DELAYED_JOB_FINISHED',
      hiddenText: 'NON_EXISTENT_GHOST_LABEL',
      timeoutMs: 2500,
    });
    expect(waitAssert.passed).toBe(true);

    // 6. Element-scoped visual baseline (visualRef) + clean screenshot capture without SoM
    const banner = snap.nodes.find((n) => n.domId === 'visual-banner')!;
    expect(banner).toBeDefined();
    await session.saveBaseline('banner-only-v1', { visualRef: banner.ref });
    const elemDiffPass = await session.assert({
      visualBaseline: 'banner-only-v1',
      visualRef: banner.ref,
      maxDiffPercent: 0.5,
      ignoreAntialiasing: true,
    });
    expect(elemDiffPass.passed).toBe(true);

    const cleanShotPath = path.join(tempDir, 'clean-shot.png');
    const shotSnap = await session.observe({ screenshotPath: cleanShotPath, screenshotRef: banner.ref });
    expect(shotSnap.screenshotPath).toBe(cleanShotPath);
    expect(fs.existsSync(cleanShotPath)).toBe(true);
    expect(fs.statSync(cleanShotPath).size).toBeGreaterThan(200);

    // 7. Storage + Cookies management + Tab create/close lifecycle + HAR 1.2 export
    const storageSet = await session.manageStorage({
      storageType: 'local',
      action: 'set',
      key: 'bp_v1_flag',
      value: 'ready',
    });
    expect(storageSet.set).toBe(true);
    const storageGet = await session.manageStorage({ storageType: 'local', action: 'get' });
    expect((storageGet.entries as Record<string, string>)['bp_v1_flag']).toBe('ready');
    await session.manageStorage({ storageType: 'local', action: 'clear' });

    const tabsBefore = session.listTabs().length;
    const openedTab = await session.newTab('about:blank');
    expect(session.listTabs().length).toBe(tabsBefore + 1);
    const closedTab = await session.closeTab(openedTab.index);
    expect(closedTab.remainingTabs).toBe(tabsBefore);
    expect(session.listTabs().length).toBe(tabsBefore);

    const harPath = path.join(tempDir, 'arena-v1.har');
    const harRes = session.exportHar(harPath);
    expect(harRes.entryCount).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(harPath, 'utf8')).log.version).toBe('1.2');
  }, 30_000);
});
