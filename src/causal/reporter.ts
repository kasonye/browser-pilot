import fs from 'node:fs';
import path from 'node:path';
import type {
  ActionReceipt,
  AssertOptions,
  AssertResult,
  ResolvedTargetMeta,
} from '../protocol/ipc.js';

export interface TrajectoryEntry {
  stepNumber: number;
  timestamp: number;
  kind: 'action' | 'assert';
  receipt?: ActionReceipt;
  assertion?: AssertResult;
  assertOptions?: AssertOptions;
  assertTarget?: ResolvedTargetMeta;
  screenshotBase64?: string;
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function synthesizePlaywrightLocator(t: ResolvedTargetMeta): string {
  if (t.testId) {
    return `page.getByTestId(${JSON.stringify(t.testId)})`;
  }
  if (t.domId) {
    const safeId = t.domId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `page.locator(${JSON.stringify(`[id="${safeId}"]`)})`;
  }
  if (
    (t.interactiveSource === 'native' ||
      t.interactiveSource === 'aria' ||
      t.interactiveSource === 'editable') &&
    t.name
  ) {
    const base = `page.getByRole(${JSON.stringify(t.role)}, { name: ${JSON.stringify(t.name)} })`;
    return t.ordinal ? `${base}.nth(${t.ordinal})` : base;
  }
  if (t.placeholder) {
    const base = `page.getByPlaceholder(${JSON.stringify(t.placeholder)})`;
    return t.ordinal ? `${base}.nth(${t.ordinal})` : base;
  }
  if (t.name) {
    const base = `page.getByText(${JSON.stringify(t.name)}, { exact: true })`;
    return t.ordinal ? `${base}.nth(${t.ordinal})` : base;
  }
  const fallback = `page.locator(${JSON.stringify(t.tag)})`;
  return t.ordinal ? `${fallback}.nth(${t.ordinal})` : `${fallback}.first()`;
}

/**
 * Step-by-Step Visual Evidence & Production-Grade Playwright Spec Compiler:
 * Records the live testing trajectory (preserving pre-action resolved target locators even across
 * page navigations or modal closures) and exports standalone HTML visual verification reports
 * AND runnable Playwright .spec.ts regression tests.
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

  recordAssertion(
    assertion: AssertResult,
    assertOptions?: AssertOptions,
    assertTarget?: ResolvedTargetMeta
  ): void {
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'assert',
      assertion,
      assertOptions,
      assertTarget,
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

        const shotMime = entry.screenshotBase64?.startsWith('iVBOR') ? 'image/png' : 'image/webp';
        const shotHtml = entry.screenshotBase64
          ? `<img class="step-shot" src="data:${shotMime};base64,${entry.screenshotBase64}" alt="Step ${entry.stepNumber}" />`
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
        const target = entry.receipt.resolvedTarget;
        const destTarget = entry.receipt.resolvedDestTarget;
        const loc = target ? synthesizePlaywrightLocator(target) : undefined;

        if (a.stepNote) {
          lines.push(`  // ${a.stepNote.replace(/\r?\n/g, ' ')}`);
        }

        switch (a.op) {
          case 'goto':
            if (a.value) lines.push(`  await page.goto(${JSON.stringify(a.value)});`);
            break;
          case 'reload':
            lines.push(`  await page.reload();`);
            break;
          case 'back':
            lines.push(`  await page.goBack();`);
            break;
          case 'forward':
            lines.push(`  await page.goForward();`);
            break;
          case 'wait':
            lines.push(`  await page.waitForTimeout(${Math.max(10, Number(a.value ?? 200))});`);
            break;
          case 'click':
            if (loc) lines.push(`  await ${loc}.click();`);
            break;
          case 'dblclick':
            if (loc) lines.push(`  await ${loc}.dblclick();`);
            break;
          case 'rightclick':
            if (loc) lines.push(`  await ${loc}.click({ button: 'right' });`);
            break;
          case 'hover':
            if (loc) lines.push(`  await ${loc}.hover();`);
            break;
          case 'fill':
          case 'type':
            if (loc && a.value !== undefined) {
              lines.push(`  await ${loc}.fill(${JSON.stringify(a.value)});`);
              if (a.submit) lines.push(`  await ${loc}.press('Enter');`);
            } else if (!loc && a.value !== undefined) {
              lines.push(`  await page.keyboard.type(${JSON.stringify(a.value)});`);
              if (a.submit) lines.push(`  await page.keyboard.press('Enter');`);
            }
            break;
          case 'select':
            if (loc && a.value !== undefined) {
              if (target?.tag === 'select') {
                lines.push(`  await ${loc}.selectOption({ label: ${JSON.stringify(a.value)} });`);
              } else {
                // Non-native Portal Combobox (AntD / MUI / Radix / custom role="combobox")
                lines.push(`  await ${loc}.click();`);
                lines.push(`  await page.getByRole("option", { name: ${JSON.stringify(a.value)} }).click();`);
              }
            }
            break;
          case 'check':
            if (loc) lines.push(`  await ${loc}.check();`);
            break;
          case 'uncheck':
            if (loc) lines.push(`  await ${loc}.uncheck();`);
            break;
          case 'upload': {
            const filesList = a.files && a.files.length > 0 ? a.files : a.value ? [a.value] : [];
            if (loc && filesList.length > 0) {
              const arg = filesList.length === 1 ? JSON.stringify(filesList[0]) : JSON.stringify(filesList);
              if (target?.tag === 'input' && target.inputType === 'file') {
                lines.push(`  await ${loc}.setInputFiles(${arg});`);
              } else {
                lines.push(
                  `  const [fileChooser] = await Promise.all([page.waitForEvent('filechooser'), ${loc}.click()]);`
                );
                lines.push(`  await fileChooser.setFiles(${arg});`);
              }
            }
            break;
          }
          case 'press':
            if (loc) {
              lines.push(`  await ${loc}.press(${JSON.stringify(a.value ?? 'Enter')});`);
            } else {
              lines.push(`  await page.keyboard.press(${JSON.stringify(a.value ?? 'Enter')});`);
            }
            break;
          case 'drag':
            if (loc && destTarget) {
              const dstLoc = synthesizePlaywrightLocator(destTarget);
              lines.push(`  await ${loc}.dragTo(${dstLoc});`);
            }
            break;
        }
      } else if (entry.kind === 'assert' && entry.assertion?.passed && entry.assertOptions) {
        const opts = entry.assertOptions;
        const targetLoc = entry.assertTarget ? synthesizePlaywrightLocator(entry.assertTarget) : undefined;

        if (opts.visibleText) {
          lines.push(`  await expect(page.getByText(${JSON.stringify(opts.visibleText)}).first()).toBeVisible();`);
        }
        if (opts.hiddenText) {
          lines.push(`  await expect(page.getByText(${JSON.stringify(opts.hiddenText)})).toBeHidden();`);
        }
        if (opts.urlIncludes) {
          lines.push(`  await expect(page).toHaveURL(new RegExp(${JSON.stringify(escapeRegex(opts.urlIncludes))}));`);
        }
        if (targetLoc && opts.expectedValue !== undefined) {
          lines.push(`  await expect(${targetLoc}).toHaveValue(${JSON.stringify(opts.expectedValue)});`);
        }
        if (targetLoc && opts.expectedState) {
          switch (opts.expectedState) {
            case 'disabled':
              lines.push(`  await expect(${targetLoc}).toBeDisabled();`);
              break;
            case 'enabled':
              lines.push(`  await expect(${targetLoc}).toBeEnabled();`);
              break;
            case 'checked':
              lines.push(`  await expect(${targetLoc}).toBeChecked();`);
              break;
            case 'unchecked':
              lines.push(`  await expect(${targetLoc}).not.toBeChecked();`);
              break;
            case 'visible':
              lines.push(`  await expect(${targetLoc}).toBeVisible();`);
              break;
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
