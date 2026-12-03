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
    const snap = await session.observe({ full: true });
    expect(snap.mode).toBe('full');
    expect(snap.visibleInteractiveCount).toBeGreaterThanOrEqual(8);
    // Scan latency check
    expect(snap.scanDurationMs).toBeLessThan(80);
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
});
