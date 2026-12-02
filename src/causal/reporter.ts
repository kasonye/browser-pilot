import fs from 'node:fs';
import path from 'node:path';
import type { ActionReceipt, AssertResult } from '../protocol/ipc.js';

export interface TrajectoryEntry {
  stepNumber: number;
  timestamp: number;
  kind: 'action' | 'assert';
  receipt?: ActionReceipt;
  assertion?: AssertResult;
  screenshotBase64?: string;
}

/**
 * Step-by-Step Visual Evidence & Spec Exporter:
 * Records the live testing trajectory and exports standalone HTML visual verification reports
 * AND optional deterministic Playwright .spec.ts regression scripts.
 */
export class TrajectoryReporter {
  private readonly entries: TrajectoryEntry[] = [];

  recordAction(receipt: ActionReceipt, screenshotBase64?: string): void {
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'action',
      receipt,
      screenshotBase64,
    });
  }

  recordAssertion(assertion: AssertResult): void {
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'assert',
      assertion,
    });
  }

  getEntries(): TrajectoryEntry[] {
    return this.entries;
  }

  exportHtmlReport(outPath: string, sessionTitle = 'Browser-Pilot Interactive QA Report'): string {
    const absPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const totalSteps = this.entries.length;
    const failedSteps = this.entries.filter(
      (e) => (e.receipt && !e.receipt.ok) || (e.assertion && !e.assertion.passed)
    ).length;

    const rowsHtml = this.entries
      .map((entry) => {
        if (entry.kind === 'assert' && entry.assertion) {
          const badge = entry.assertion.passed
            ? '<span class="badge pass">ASSERT PASS</span>'
            : '<span class="badge fail">ASSERT FAIL</span>';
          return `<div class="card">
            <div class="card-header">#${entry.stepNumber} ${badge}</div>
            <pre>${escapeHtml(entry.assertion.formatted)}</pre>
          </div>`;
        }

        const r = entry.receipt!;
        const statusClass = r.status === 'OK' ? 'pass' : r.status === 'NO_EFFECT' ? 'warn' : 'fail';
        const cmdDesc = `${r.action.op}${r.action.ref ? ` ${r.action.ref}` : ''}${
          r.action.value !== undefined ? ` "${r.action.value}"` : ''
        }`;

        const anomaliesHtml = [
          ...r.telemetry.networkAnomalies.map((a) => `<li class="err-item">[NET] ${escapeHtml(a.summary)}</li>`),
          ...r.telemetry.consoleAnomalies.map((c) => `<li class="err-item">[${c.level.toUpperCase()}] ${escapeHtml(c.text)}</li>`),
        ].join('');

        const shotHtml = entry.screenshotBase64
          ? `<img class="step-shot" src="data:image/webp;base64,${entry.screenshotBase64}" alt="Step ${entry.stepNumber}" />`
          : '';

        return `<div class="card">
          <div class="card-header">
            <span>#${entry.stepNumber} <strong>${escapeHtml(cmdDesc)}</strong> ${
              r.action.stepNote ? `— <em>${escapeHtml(r.action.stepNote)}</em>` : ''
            }</span>
            <span><span class="badge ${statusClass}">${r.status}</span> <small>${r.durationMs}ms (settle ${
              r.causal.settleDurationMs
            }ms)</small></span>
          </div>
          <div class="meta">Causal Signals: <code>${r.causal.signals.join(', ') || 'none'}</code> | API Reqs: ${
            r.telemetry.causalRequests
          }</div>
          ${anomaliesHtml ? `<ul class="err-list">${anomaliesHtml}</ul>` : ''}
          <pre>${escapeHtml(r.snapshot.formatted)}</pre>
          ${shotHtml}
        </div>`;
      })
      .join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(sessionTitle)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; max-width: 1080px; margin: 0 auto; padding: 24px; }
  h1 { margin-top: 0; font-size: 22px; }
  .summary { display: flex; gap: 16px; margin-bottom: 20px; background: #1e293b; padding: 14px 18px; border-radius: 8px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 14px 16px; margin-bottom: 14px; }
  .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .badge { padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 700; }
  .pass { background: #059669; color: #fff; }
  .warn { background: #d97706; color: #fff; }
  .fail { background: #e11d48; color: #fff; }
  .meta { font-size: 12px; color: #94a3b8; margin-bottom: 8px; }
  .err-list { margin: 8px 0; padding-left: 18px; color: #fda4af; font-size: 13px; }
  pre { background: #020617; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 12px; color: #cbd5e1; margin: 8px 0 0; }
  .step-shot { max-width: 100%; border-radius: 6px; margin-top: 10px; border: 1px solid #475569; }
</style>
</head>
<body>
  <h1>${escapeHtml(sessionTitle)}</h1>
  <div class="summary">
    <div>Total Steps: <strong>${totalSteps}</strong></div>
    <div>Anomalies / Failures: <strong>${failedSteps}</strong></div>
    <div>Generated: <strong>${new Date().toISOString()}</strong></div>
  </div>
  ${rowsHtml}
</body>
</html>`;

    fs.writeFileSync(absPath, html, 'utf8');
    return absPath;
  }

  exportPlaywrightSpec(specPath: string): string {
    const absPath = path.resolve(specPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const lines: string[] = [
      `import { test, expect } from '@playwright/test';`,
      ``,
      `test('exported browser-pilot verified flow', async ({ page }) => {`,
    ];

    for (const entry of this.entries) {
      if (entry.kind === 'action' && entry.receipt?.ok) {
        const a = entry.receipt.action;
        const targetNode = a.ref
          ? entry.receipt.snapshot.nodes.find((n) => n.ref === a.ref)
          : undefined;

        if (a.op === 'goto' && a.value) {
          lines.push(`  await page.goto(${JSON.stringify(a.value)});`);
        } else if (a.op === 'click' && targetNode) {
          lines.push(
            `  await page.getByRole(${JSON.stringify(targetNode.role)}, { name: ${JSON.stringify(
              targetNode.name
            )} }).click();`
          );
        } else if (a.op === 'fill' && targetNode && a.value !== undefined) {
          lines.push(
            `  await page.getByRole(${JSON.stringify(targetNode.role)}, { name: ${JSON.stringify(
              targetNode.name
            )} }).fill(${JSON.stringify(a.value)});`
          );
        } else if (a.op === 'press' && a.value) {
          lines.push(`  await page.keyboard.press(${JSON.stringify(a.value)});`);
        }
      } else if (entry.kind === 'assert' && entry.assertion?.passed) {
        for (const c of entry.assertion.checks) {
          if (c.name === 'visibleText') {
            lines.push(`  await expect(page.getByText(${JSON.stringify(c.detail)})).toBeVisible();`);
          }
        }
      }
    }

    lines.push(`});`, ``);
    fs.writeFileSync(absPath, lines.join('\n'), 'utf8');
    return absPath;
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
