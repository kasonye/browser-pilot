import fs from 'node:fs';
import path from 'node:path';
import type {
  ActionReceipt,
  AssertOptions,
  AssertResult,
  DialogPolicy,
  EmulationOptions,
  MockRuleInput,
  ResolvedTargetMeta,
} from '../protocol/ipc.js';

export interface TrajectoryEntry {
  stepNumber: number;
  timestamp: number;
  kind: 'action' | 'assert' | 'dialog' | 'mock' | 'emulate';
  receipt?: ActionReceipt;
  assertion?: AssertResult;
  assertOptions?: AssertOptions;
  assertTarget?: ResolvedTargetMeta;
  dialogPolicy?: DialogPolicy;
  mockRule?: MockRuleInput;
  emulation?: EmulationOptions;
  screenshotBase64?: string;
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detects framework auto-generated / ephemeral DOM IDs that break across test runs
 * (React useId `:r1:`, AntD `rc_select_0`, MUI `mui-123`, Radix `radix-:r2:`, HeadlessUI, UUIDs).
 */
export function isUnstableGeneratedId(domId: string): boolean {
  if (/^:r[0-9a-z]+:$/i.test(domId)) return true;
  if (/^_r_[0-9a-z]+_$/i.test(domId)) return true;
  if (/^(?:rc_select|mui|radix|headlessui|el-id|ant-select|downshift|react-select|chakra|ng-c\d|ember\d|v-\d)[-_:]?/i.test(domId)) {
    return true;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(domId)) return true;
  return false;
}

export function synthesizePlaywrightLocator(t: ResolvedTargetMeta): string {
  let root = 'page';
  if (Array.isArray(t.framePath) && t.framePath.length > 0) {
    for (const sel of t.framePath) {
      root += `.frameLocator(${JSON.stringify(sel)})`;
    }
  }

  if (t.testId) {
    return `${root}.getByTestId(${JSON.stringify(t.testId)})`;
  }
  if (t.domId && !isUnstableGeneratedId(t.domId)) {
    const safeId = t.domId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `${root}.locator(${JSON.stringify(`[id="${safeId}"]`)})`;
  }
  if (
    (t.interactiveSource === 'native' ||
      t.interactiveSource === 'aria' ||
      t.interactiveSource === 'editable') &&
    t.name
  ) {
    const base = `${root}.getByRole(${JSON.stringify(t.role)}, { name: ${JSON.stringify(t.name)} })`;
    return t.ordinal ? `${base}.nth(${t.ordinal})` : base;
  }
  if (t.placeholder) {
    const base = `${root}.getByPlaceholder(${JSON.stringify(t.placeholder)})`;
    return t.ordinal ? `${base}.nth(${t.ordinal})` : base;
  }
  if (t.name) {
    const base = `${root}.getByText(${JSON.stringify(t.name)}, { exact: true })`;
    return t.ordinal ? `${base}.nth(${t.ordinal})` : base;
  }
  const fallback = `${root}.locator(${JSON.stringify(t.tag)})`;
  return t.ordinal ? `${fallback}.nth(${t.ordinal})` : `${fallback}.first()`;
}

/**
 * Step-by-Step Visual Evidence & Production-Grade Playwright Spec Compiler:
 * Records the live testing trajectory (preserving pre-action resolved target locators, iframe paths,
 * emulation presets, dialog policies, and network mocks) and exports standalone filterable HTML
 * visual verification reports AND runnable Playwright `.spec.ts` regression tests.
 */
export class TrajectoryReporter {
  private readonly entries: TrajectoryEntry[] = [];
  private screenshotCount = 0;
  private readonly maxInlineScreenshots = 40;

  recordAction(receipt: ActionReceipt, screenshotBase64?: string): void {
    let keptShot = screenshotBase64;
    if (keptShot) {
      this.screenshotCount++;
      // Cap in-memory inline screenshots in ultra-long sessions to prevent unbounded RAM growth
      if (this.screenshotCount > this.maxInlineScreenshots && receipt.ok) {
        keptShot = undefined;
      }
    }
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'action',
      receipt,
      screenshotBase64: keptShot,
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

  recordDialogPolicy(policy: DialogPolicy): void {
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'dialog',
      dialogPolicy: policy,
    });
  }

  recordMockRule(rule: MockRuleInput): void {
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'mock',
      mockRule: rule,
    });
  }

  recordEmulation(emulation: EmulationOptions): void {
    this.entries.push({
      stepNumber: this.entries.length + 1,
      timestamp: Date.now(),
      kind: 'emulate',
      emulation,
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
          const isFail = !entry.assertion.passed;
          const badge = entry.assertion.passed
            ? '<span class="badge pass">ASSERT PASS</span>'
            : '<span class="badge fail">ASSERT FAIL</span>';
          return `<div class="card" data-status="${isFail ? 'fail' : 'pass'}">
            <div class="card-header">#${entry.stepNumber} ${badge}</div>
            <pre>${escapeHtml(entry.assertion.formatted)}</pre>
          </div>`;
        }

        if (entry.kind === 'dialog' && entry.dialogPolicy) {
          return `<div class="card" data-status="pass">
            <div class="card-header">#${entry.stepNumber} <span class="badge pass">DIALOG POLICY</span></div>
            <div class="meta">Action: <code>${escapeHtml(entry.dialogPolicy.action)}</code>${
              entry.dialogPolicy.promptText ? ` | Prompt: <code>${escapeHtml(entry.dialogPolicy.promptText)}</code>` : ''
            }</div>
          </div>`;
        }

        if (entry.kind === 'emulate' && entry.emulation) {
          return `<div class="card" data-status="pass">
            <div class="card-header">#${entry.stepNumber} <span class="badge info">EMULATE</span></div>
            <div class="meta"><code>${escapeHtml(JSON.stringify(entry.emulation))}</code></div>
          </div>`;
        }

        if (entry.kind === 'mock' && entry.mockRule) {
          return `<div class="card" data-status="pass">
            <div class="card-header">#${entry.stepNumber} <span class="badge warn">NETWORK MOCK</span></div>
            <div class="meta"><code>${escapeHtml(entry.mockRule.stage ?? 'Request')} ${escapeHtml(entry.mockRule.method ?? 'ANY')} ${escapeHtml(entry.mockRule.urlPattern)}</code> -> ${
              entry.mockRule.abortError
                ? 'ABORT'
                : entry.mockRule.patchJson
                  ? `PATCH JSON`
                  : `HTTP ${entry.mockRule.status ?? 200}`
            }</div>
          </div>`;
        }

        const r = entry.receipt!;
        const statusClass = r.status === 'OK' ? 'pass' : r.status === 'NO_EFFECT' ? 'warn' : 'fail';
        const isPasswordInput =
          r.resolvedTarget?.inputType === 'password' &&
          (r.action.op === 'fill' || r.action.op === 'type');
        const displayVal = isPasswordInput ? '********' : r.action.value;
        const cmdDesc = `${r.action.op}${r.action.ref ? ` ${r.action.ref}` : ''}${
          displayVal !== undefined ? ` "${displayVal}"` : ''
        }`;

        const anomaliesHtml = [
          ...r.telemetry.networkAnomalies.map((a) => `<li class="err-item">[NET] ${escapeHtml(a.summary)}</li>`),
          ...r.telemetry.consoleAnomalies.map((c) => `<li class="err-item">[${c.level.toUpperCase()}] ${escapeHtml(c.text)}</li>`),
        ].join('');

        const shotMime = entry.screenshotBase64?.startsWith('iVBOR') ? 'image/png' : 'image/webp';
        const shotHtml = entry.screenshotBase64
          ? `<img class="step-shot" src="data:${shotMime};base64,${entry.screenshotBase64}" alt="Step ${entry.stepNumber}" />`
          : '';

        return `<div class="card" data-status="${r.ok ? 'pass' : 'fail'}">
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
  .summary { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between; margin-bottom: 20px; background: #1e293b; padding: 14px 18px; border-radius: 8px; }
  .filters button { background: #334155; color: #e2e8f0; border: 1px solid #475569; border-radius: 6px; padding: 5px 10px; cursor: pointer; margin-left: 6px; font-size: 12px; }
  .filters button.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 14px 16px; margin-bottom: 14px; }
  .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .badge { padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 700; }
  .pass { background: #059669; color: #fff; }
  .info { background: #2563eb; color: #fff; }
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
    <div style="display:flex;gap:18px;">
      <div>Total Steps: <strong>${totalSteps}</strong></div>
      <div>Anomalies / Failures: <strong>${failedSteps}</strong></div>
      <div>Generated: <strong>${new Date().toISOString()}</strong></div>
    </div>
    <div class="filters">
      <button class="active" onclick="filterCards('all', this)">All (${totalSteps})</button>
      <button onclick="filterCards('fail', this)">Failures Only (${failedSteps})</button>
    </div>
  </div>
  ${rowsHtml}
  <script>
    function filterCards(mode, btn) {
      document.querySelectorAll('.filters button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.card').forEach(c => {
        c.style.display = (mode === 'all' || c.dataset.status === 'fail') ? '' : 'none';
      });
    }
  </script>
</body>
</html>`;

    fs.writeFileSync(absPath, html, 'utf8');
    return absPath;
  }

  exportPlaywrightSpec(specPath: string): string {
    const absPath = path.resolve(specPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    // Extract initial test.use(...) context overrides from recorded emulations if present
    const firstEmu = this.entries.find((e) => e.kind === 'emulate' && e.emulation)?.emulation;
    const useOpts: Record<string, unknown> = {};
    if (firstEmu) {
      if (firstEmu.viewport) useOpts.viewport = { width: firstEmu.viewport.width, height: firstEmu.viewport.height };
      else if (firstEmu.device === 'mobile') useOpts.viewport = { width: 390, height: 844 };
      else if (firstEmu.device === 'tablet') useOpts.viewport = { width: 820, height: 1180 };
      if (firstEmu.colorScheme) useOpts.colorScheme = firstEmu.colorScheme;
      if (firstEmu.timezoneId) useOpts.timezoneId = firstEmu.timezoneId;
      if (firstEmu.locale) useOpts.locale = firstEmu.locale;
      if (firstEmu.extraHeaders) useOpts.extraHTTPHeaders = firstEmu.extraHeaders;
    }

    const lines: string[] = [
      `import { test, expect } from '@playwright/test';`,
      ``,
    ];
    if (Object.keys(useOpts).length > 0) {
      lines.push(`test.use(${JSON.stringify(useOpts, null, 2)});`, ``);
    }
    lines.push(`test('exported browser-pilot verified flow', async ({ page }) => {`);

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
            if (a.waitForResponse) {
              const pat = a.waitForResponse.includes('*')
                ? `new RegExp(${JSON.stringify(escapeRegex(a.waitForResponse).replace(/\\\*/g, '.*'))})`
                : JSON.stringify(a.waitForResponse);
              lines.push(`  await page.waitForResponse((res) => ${
                a.waitForResponse.includes('*') ? `${pat}.test(res.url())` : `res.url().includes(${pat})`
              });`);
            } else if (a.waitForText) {
              lines.push(`  await expect(page.getByText(${JSON.stringify(a.waitForText)}).first()).toBeVisible();`);
            } else if (a.waitForHidden) {
              lines.push(`  await expect(page.getByText(${JSON.stringify(a.waitForHidden)})).toBeHidden();`);
            } else if (a.waitForUrl) {
              lines.push(`  await expect(page).toHaveURL(new RegExp(${JSON.stringify(escapeRegex(a.waitForUrl))}));`);
            } else {
              lines.push(`  await page.waitForTimeout(${Math.max(10, Number(a.value ?? 200))});`);
            }
            break;
          case 'click':
            if (loc) lines.push(`  await ${loc}.click();`);
            else if (typeof a.x === 'number' && typeof a.y === 'number') {
              lines.push(`  await page.mouse.click(${Math.round(a.x)}, ${Math.round(a.y)});`);
            }
            break;
          case 'dblclick':
            if (loc) lines.push(`  await ${loc}.dblclick();`);
            else if (typeof a.x === 'number' && typeof a.y === 'number') {
              lines.push(`  await page.mouse.dblclick(${Math.round(a.x)}, ${Math.round(a.y)});`);
            }
            break;
          case 'rightclick':
            if (loc) lines.push(`  await ${loc}.click({ button: 'right' });`);
            else if (typeof a.x === 'number' && typeof a.y === 'number') {
              lines.push(`  await page.mouse.click(${Math.round(a.x)}, ${Math.round(a.y)}, { button: 'right' });`);
            }
            break;
          case 'hover':
            if (loc) lines.push(`  await ${loc}.hover();`);
            break;
          case 'scroll':
            if (a.scrollToFind) {
              lines.push(`  await page.getByText(${JSON.stringify(a.scrollToFind)}).first().scrollIntoViewIfNeeded();`);
            } else {
              lines.push(`  await page.mouse.wheel(${Math.round(a.deltaX ?? 0)}, ${Math.round(a.deltaY ?? 450)});`);
            }
            break;
          case 'fill':
          case 'type': {
            const isSecret = target?.inputType === 'password';
            const valueExpr = isSecret
              ? `process.env.BP_TEST_PASSWORD ?? ''`
              : JSON.stringify(a.value);
            const secretComment = isSecret ? ' // redacted password secret' : '';
            if (loc && a.value !== undefined) {
              lines.push(`  await ${loc}.fill(${valueExpr});${secretComment}`);
              if (a.submit) lines.push(`  await ${loc}.press('Enter');`);
            } else if (!loc && a.value !== undefined) {
              lines.push(`  await page.keyboard.type(${valueExpr});${secretComment}`);
              if (a.submit) lines.push(`  await page.keyboard.press('Enter');`);
            }
            break;
          }
          case 'select':
            if (loc && a.value !== undefined) {
              if (target?.tag === 'select') {
                lines.push(`  await ${loc}.selectOption({ label: ${JSON.stringify(a.value)} });`);
              } else {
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
      } else if (entry.kind === 'dialog' && entry.dialogPolicy) {
        const dp = entry.dialogPolicy;
        if (dp.action === 'dismiss') {
          lines.push(`  page.once('dialog', (d) => d.dismiss());`);
        } else if (dp.promptText !== undefined) {
          lines.push(`  page.once('dialog', (d) => d.accept(${JSON.stringify(dp.promptText)}));`);
        } else {
          lines.push(`  page.once('dialog', (d) => d.accept());`);
        }
      } else if (entry.kind === 'mock' && entry.mockRule) {
        const mr = entry.mockRule;
        const routePattern = JSON.stringify(mr.urlPattern.includes('*') ? mr.urlPattern : `**/*${mr.urlPattern}*`);
        const timesOpt = mr.times ? `, { times: ${mr.times} }` : '';
        if (mr.abortError) {
          lines.push(`  await page.route(${routePattern}, (route) => route.abort()${timesOpt});`);
        } else if (mr.patchJson) {
          lines.push(
            `  await page.route(${routePattern}, async (route) => { const resp = await route.fetch(); const json = await resp.json(); await route.fulfill({ response: resp, json: { ...json, ...${JSON.stringify(mr.patchJson)} } }); }${timesOpt});`
          );
        } else {
          lines.push(
            `  await page.route(${routePattern}, (route) => route.fulfill({ status: ${mr.status ?? 200}, contentType: ${JSON.stringify(
              mr.contentType ?? 'application/json'
            )}, body: ${JSON.stringify(mr.body ?? '')} })${timesOpt});`
          );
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
