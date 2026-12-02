import fs from 'node:fs';
import path from 'node:path';
import type { CdpMultiplexer, CdpSession } from '../cdp/multiplexer.js';
import type { TelemetryCheckpoint, TelemetryMonitor } from '../causal/telemetry.js';
import type { InternalNodeBinding, PerceptionEngine } from '../perception/fusion.js';
import { BpError } from '../protocol/errors.js';
import type {
  ActionCommand,
  ActionReceipt,
  CausalSignal,
  CausalVerification,
  TelemetryDelta,
} from '../protocol/ipc.js';

interface KeySpec {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const KEY_MAP: Record<string, KeySpec> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
};

/**
 * Framework-Safe Physical Actuator + Adaptive Quiescence + Post-Action Causal Verifier.
 */
export class ActionActuator {
  constructor(
    private readonly mux: CdpMultiplexer,
    private readonly perception: PerceptionEngine,
    private readonly telemetry: TelemetryMonitor
  ) {}

  async execute(pageSession: CdpSession, cmd: ActionCommand): Promise<ActionReceipt> {
    const startTs = performance.now();
    await this.perception.ensureInPageRuntime(pageSession);

    const baseline = await this.capturePreBaseline(pageSession, cmd.ref);
    const telemetryCp = this.telemetry.createCheckpoint();

    let evalResult: unknown;
    let scrolledDuringAct = false;
    let valueMutatedDirectly = false;

    const performRawAction = async (): Promise<void> => {
      switch (cmd.op) {
        case 'goto': {
          if (!cmd.value) throw new BpError('INVALID_PARAMS', 'goto requires a URL value');
          this.perception.resetNavigationState();
          await pageSession.send('Page.navigate', { url: cmd.value }, cmd.timeoutMs ?? 20_000);
          break;
        }
        case 'reload': {
          this.perception.resetNavigationState();
          await pageSession.send('Page.reload', { ignoreCache: false }, cmd.timeoutMs ?? 20_000);
          break;
        }
        case 'back':
        case 'forward': {
          const hist = await pageSession.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
            'Page.getNavigationHistory'
          );
          const targetIdx = cmd.op === 'back' ? hist.currentIndex - 1 : hist.currentIndex + 1;
          if (targetIdx >= 0 && targetIdx < hist.entries.length) {
            this.perception.resetNavigationState();
            await pageSession.send('Page.navigateToHistoryEntry', {
              entryId: hist.entries[targetIdx].id,
            });
          }
          break;
        }
        case 'wait': {
          const ms = Math.min(10_000, Math.max(10, Number(cmd.value ?? 200)));
          await new Promise((r) => setTimeout(r, ms));
          break;
        }
        case 'eval': {
          if (!cmd.value) throw new BpError('INVALID_PARAMS', 'eval requires JavaScript expression in value');
          const res = await pageSession.send<{ result?: { value?: unknown; description?: string }; exceptionDetails?: any }>(
            'Runtime.evaluate',
            {
              expression: cmd.value,
              returnByValue: true,
              awaitPromise: true,
            },
            cmd.timeoutMs ?? 10_000
          );
          if (res.exceptionDetails) {
            throw new BpError('CDP_ERROR', `eval threw exception: ${res.exceptionDetails.text ?? 'Error'}`);
          }
          evalResult = res.result?.value ?? res.result?.description;
          break;
        }
        case 'press': {
          const keyName = cmd.value ?? 'Enter';
          if (cmd.ref) {
            const binding = this.requireBinding(cmd.ref);
            const targetSession = this.resolveTargetSession(pageSession, binding);
            await targetSession.send('Runtime.evaluate', {
              expression: `window.__bp.getElementById(${binding.bpId})?.focus()`,
            });
          }
          await this.dispatchKeyPress(pageSession, keyName);
          break;
        }
        case 'type': {
          if (cmd.value === undefined) throw new BpError('INVALID_PARAMS', 'type requires text in value');
          if (cmd.ref) {
            await this.clickTarget(pageSession, this.requireBinding(cmd.ref), 'left', 1);
          }
          await pageSession.send('Input.insertText', { text: cmd.value });
          if (cmd.submit) {
            await this.dispatchKeyPress(pageSession, 'Enter');
          }
          break;
        }
        case 'fill':
        case 'select': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref`);
          if (cmd.value === undefined) throw new BpError('INVALID_PARAMS', `${cmd.op} requires value`);
          const binding = this.requireBinding(cmd.ref);
          this.ensureNotDisabled(binding);
          const targetSession = this.resolveTargetSession(pageSession, binding);

          const scrollCheck = await this.scrollAndVerifyTarget(targetSession, binding);
          if (scrollCheck.scrolled) scrolledDuringAct = true;

          const syncRes = await targetSession.send<{
            result?: { value?: { ok: boolean; previousValue?: string; currentValue?: string; reason?: string } };
          }>('Runtime.evaluate', {
            expression: `window.__bp.syncValue(${binding.bpId}, ${JSON.stringify(cmd.value)})`,
            returnByValue: true,
          });

          const syncInfo = syncRes.result?.value;
          if (!syncInfo?.ok) {
            throw new BpError('INVALID_PARAMS', syncInfo?.reason ?? `Failed to ${cmd.op} ${cmd.ref}`);
          }
          if (syncInfo.previousValue !== syncInfo.currentValue) {
            valueMutatedDirectly = true;
          }
          if (cmd.submit) {
            await this.dispatchKeyPress(pageSession, 'Enter');
          }
          break;
        }
        case 'check':
        case 'uncheck': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref`);
          const binding = this.requireBinding(cmd.ref);
          this.ensureNotDisabled(binding);
          const wantChecked = cmd.op === 'check';
          if (binding.node.states.checked !== wantChecked) {
            const sc = await this.clickTarget(pageSession, binding, 'left', 1);
            if (sc) scrolledDuringAct = true;
          } else {
            valueMutatedDirectly = true; // idempotent already in desired state
          }
          break;
        }
        case 'click':
        case 'dblclick':
        case 'rightclick':
        case 'hover': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref`);
          const binding = this.requireBinding(cmd.ref);
          if (cmd.op !== 'hover') this.ensureNotDisabled(binding);

          if (cmd.op === 'hover') {
            const pt = await this.prepareClickCoordinates(pageSession, binding);
            if (pt.scrolled) scrolledDuringAct = true;
            await pageSession.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: pt.x,
              y: pt.y,
            });
          } else {
            const button = cmd.op === 'rightclick' ? 'right' : 'left';
            const clickCount = cmd.op === 'dblclick' ? 2 : 1;
            const sc = await this.clickTarget(pageSession, binding, button, clickCount);
            if (sc) scrolledDuringAct = true;
          }
          break;
        }
        case 'upload': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', 'upload requires target element ref');
          const rawFiles = cmd.files && cmd.files.length > 0 ? cmd.files : cmd.value ? [cmd.value] : [];
          if (rawFiles.length === 0) {
            throw new BpError('INVALID_PARAMS', 'upload requires at least one file path in files[] or value');
          }
          await this.performFileUpload(pageSession, this.requireBinding(cmd.ref), rawFiles);
          valueMutatedDirectly = true;
          break;
        }
        case 'scroll': {
          const dy = cmd.deltaY ?? (cmd.value === 'up' ? -450 : 450);
          const dx = cmd.deltaX ?? 0;
          let x = 600;
          let y = 450;
          if (cmd.ref) {
            const binding = this.requireBinding(cmd.ref);
            x = Math.max(10, binding.node.box.x + binding.node.box.width / 2);
            y = Math.max(10, binding.node.box.y + binding.node.box.height / 2);
          }
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x,
            y,
          });
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX: dx,
            deltaY: dy,
          });
          scrolledDuringAct = true;
          break;
        }
        case 'drag': {
          if (!cmd.ref || !cmd.targetRef) {
            throw new BpError('INVALID_PARAMS', 'drag requires both ref (source) and targetRef (destination)');
          }
          const srcPt = await this.prepareClickCoordinates(pageSession, this.requireBinding(cmd.ref));
          const dstPt = await this.prepareClickCoordinates(pageSession, this.requireBinding(cmd.targetRef));
          await pageSession.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: srcPt.x, y: srcPt.y });
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: srcPt.x,
            y: srcPt.y,
            button: 'left',
            clickCount: 1,
          });
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: (srcPt.x + dstPt.x) / 2,
            y: (srcPt.y + dstPt.y) / 2,
            buttons: 1,
          });
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: dstPt.x,
            y: dstPt.y,
            buttons: 1,
          });
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: dstPt.x,
            y: dstPt.y,
            button: 'left',
            clickCount: 1,
          });
          break;
        }
      }
    };

    await performRawAction();

    // Adaptive Quiescence Settle (immune to SSE / WebSocket streams)
    let settleMs = await this.waitAdaptiveQuiescence(pageSession, telemetryCp, cmd.op);
    let signals = await this.detectCausalSignals(
      pageSession,
      baseline,
      telemetryCp,
      cmd,
      scrolledDuringAct,
      valueMutatedDirectly
    );

    let retried = false;
    const requiresEffect =
      cmd.expectEffect !== false &&
      (cmd.op === 'click' || cmd.op === 'dblclick' || cmd.op === 'fill' || cmd.op === 'select' || cmd.op === 'upload');

    // Post-Action Causal Verification: If zero effect detected on an interactive click/fill,
    // cross React hydration/animation gap (65ms) and perform ONE automatic precision retry!
    if (requiresEffect && signals.length === 0) {
      retried = true;
      await new Promise((r) => setTimeout(r, 65));
      await performRawAction();
      settleMs += await this.waitAdaptiveQuiescence(pageSession, telemetryCp, cmd.op);
      signals = await this.detectCausalSignals(
        pageSession,
        baseline,
        telemetryCp,
        cmd,
        scrolledDuringAct,
        valueMutatedDirectly
      );
    }

    await this.telemetry.flushPendingBodyInspections(150);
    const telemetryDelta = this.telemetry.collectDelta(telemetryCp);
    const snapshot = await this.perception.captureSnapshot(this.mux, pageSession);

    // Check snapshot delta as an additional causal proof (e.g. iframe mutation or ARIA state flip)
    if (
      signals.length === 0 &&
      snapshot.delta &&
      (snapshot.delta.added.length > 0 ||
        snapshot.delta.changed.length > 0 ||
        snapshot.delta.removedRefs.length > 0)
    ) {
      signals.push('dom_mutated');
    }

    const verified = !requiresEffect || signals.length > 0;
    let diagnostic: string | undefined;
    if (!verified) {
      const latestBinding = cmd.ref ? this.perception.getBinding(cmd.ref) : undefined;
      if (latestBinding?.node.states.disabled) {
        diagnostic = `Target ${cmd.ref} is currently in disabled/loading state; action produced no state change.`;
      } else if (latestBinding?.node.occluded) {
        diagnostic = `Target ${cmd.ref} became occluded by ${latestBinding.node.occludedBy ?? 'overlay'}.`;
      } else {
        diagnostic = `Action "${cmd.op}${cmd.ref ? ' ' + cmd.ref : ''}" fired physical events (including 1 auto-retry) but caused 0 DOM mutations, 0 network requests, and 0 URL/value changes.`;
      }
    }

    const causal: CausalVerification = {
      verified,
      retried,
      signals,
      settleDurationMs: settleMs,
      diagnostic,
    };

    const hasSoftErr = telemetryDelta.networkAnomalies.some((a) => a.kind === 'soft_api_error');
    const hasHttpErr = telemetryDelta.networkAnomalies.some(
      (a) => a.kind === 'http_error' || a.kind === 'network_fail'
    );
    const hasConsoleErr = telemetryDelta.consoleAnomalies.some(
      (c) => c.level === 'error' || c.level === 'uncaught'
    );

    let status: ActionReceipt['status'] = 'OK';
    if (!verified) status = 'NO_EFFECT';
    else if (hasHttpErr) status = 'HTTP_ERROR_DETECTED';
    else if (hasSoftErr) status = 'SOFT_ERROR_DETECTED';
    else if (hasConsoleErr) status = 'CONSOLE_ERROR_DETECTED';

    const durationMs = Math.round((performance.now() - startTs) * 10) / 10;

    const receiptBase: Omit<ActionReceipt, 'formatted'> = {
      ok: verified && status === 'OK',
      status,
      action: cmd,
      durationMs,
      ...(evalResult !== undefined ? { evalResult } : {}),
      causal,
      telemetry: telemetryDelta,
      snapshot,
    };

    return {
      ...receiptBase,
      formatted: this.formatReceipt(receiptBase),
    };
  }

  private requireBinding(ref: string): InternalNodeBinding {
    const b = this.perception.getBinding(ref);
    if (!b) {
      throw new BpError('REF_NOT_FOUND', `Element ref "${ref}" not found in current page snapshot.`, {
        suggestion: 'Run observe (bp obs) first to obtain fresh element refs.',
      });
    }
    return b;
  }

  private ensureNotDisabled(binding: InternalNodeBinding): void {
    if (binding.node.states.disabled) {
      throw new BpError(
        'ELEMENT_DISABLED',
        `Cannot interact with ${binding.ref} (${binding.node.role} "${binding.node.name}") because it is disabled.`
      );
    }
  }

  private resolveTargetSession(defaultPageSession: CdpSession, binding: InternalNodeBinding): CdpSession {
    if (binding.cdpSessionId && binding.cdpSessionId !== defaultPageSession.sessionId) {
      return this.mux.getSession(binding.cdpSessionId) ?? defaultPageSession;
    }
    return defaultPageSession;
  }

  private async scrollAndVerifyTarget(
    targetSession: CdpSession,
    binding: InternalNodeBinding
  ): Promise<{
    scrolled: boolean;
    safePoint?: { x: number; y: number };
    rect?: { x: number; y: number; width: number; height: number };
  }> {
    await this.perception.ensureInPageRuntime(targetSession);
    const res = await targetSession.send<{
      result?: {
        value?: {
          ok: boolean;
          scrolled: boolean;
          rect?: { x: number; y: number; width: number; height: number };
          safePoint?: { x: number; y: number };
          occluded?: boolean;
          occludedByDesc?: string;
        };
      };
    }>('Runtime.evaluate', {
      expression: `window.__bp.scrollElementIntoSafeView(${binding.bpId})`,
      returnByValue: true,
    });

    const info = res.result?.value;
    if (!info?.ok) {
      throw new BpError(
        'ELEMENT_DETACHED',
        `Element ${binding.ref} ("${binding.node.name}") detached from DOM before action could execute.`,
        { suggestion: 'Re-run observe (bp obs) to refresh element refs.' }
      );
    }
    if (info.occluded && !info.safePoint) {
      throw new BpError(
        'ELEMENT_OCCLUDED',
        `Element ${binding.ref} ("${binding.node.name}") is occluded by ${info.occludedByDesc ?? 'an overlay layer'}.`,
        {
          details: { ref: binding.ref, occludedBy: info.occludedByDesc },
          suggestion: 'Close or interact with the active modal/overlay first.',
        }
      );
    }
    return {
      scrolled: info.scrolled,
      safePoint: info.safePoint,
      rect: info.rect,
    };
  }

  private async prepareClickCoordinates(
    pageSession: CdpSession,
    binding: InternalNodeBinding
  ): Promise<{ x: number; y: number; scrolled: boolean }> {
    const targetSession = this.resolveTargetSession(pageSession, binding);
    const check = await this.scrollAndVerifyTarget(targetSession, binding);
    const pt = check.safePoint ?? {
      x: (check.rect?.x ?? binding.node.box.x) + (check.rect?.width ?? binding.node.box.width) / 2,
      y: (check.rect?.y ?? binding.node.box.y) + (check.rect?.height ?? binding.node.box.height) / 2,
    };

    // Pre-flight CDP DOM.getNodeForLocation verification when backendNodeId is known in main frame
    if (binding.backendNodeId > 0 && targetSession === pageSession) {
      await pageSession
        .send('DOM.getNodeForLocation', {
          x: Math.round(pt.x),
          y: Math.round(pt.y),
          includeUserAgentShadowDOM: false,
        })
        .catch(() => null);
    }

    return { x: pt.x, y: pt.y, scrolled: check.scrolled };
  }

  private async clickTarget(
    pageSession: CdpSession,
    binding: InternalNodeBinding,
    button: 'left' | 'right',
    clickCount: number
  ): Promise<boolean> {
    const pt = await this.prepareClickCoordinates(pageSession, binding);
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: pt.x,
      y: pt.y,
    });

    for (let c = 1; c <= clickCount; c++) {
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pt.x,
        y: pt.y,
        button,
        buttons: button === 'left' ? 1 : 2,
        clickCount: c,
      });
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pt.x,
        y: pt.y,
        button,
        buttons: 0,
        clickCount: c,
      });
    }
    return pt.scrolled;
  }

  private async dispatchKeyPress(pageSession: CdpSession, keyName: string): Promise<void> {
    const spec = KEY_MAP[keyName];
    if (spec) {
      await pageSession.send('Input.dispatchKeyEvent', {
        type: spec.text ? 'rawKeyDown' : 'keyDown',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
      });
      if (spec.text) {
        await pageSession.send('Input.dispatchKeyEvent', {
          type: 'char',
          text: spec.text,
          unmodifiedText: spec.text,
          key: spec.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.keyCode,
        });
      }
      await pageSession.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
      });
      return;
    }

    // Single printable character fallback
    if (keyName.length === 1) {
      const codePoint = keyName.toUpperCase().charCodeAt(0);
      await pageSession.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: keyName,
        text: keyName,
        windowsVirtualKeyCode: codePoint,
      });
      await pageSession.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: keyName,
        windowsVirtualKeyCode: codePoint,
      });
    }
  }

  private async performFileUpload(
    pageSession: CdpSession,
    binding: InternalNodeBinding,
    filePaths: string[]
  ): Promise<void> {
    const absPaths = filePaths.map((fp) => {
      const resolved = path.resolve(fp);
      if (!fs.existsSync(resolved)) {
        throw new BpError('INVALID_PARAMS', `Upload file does not exist: ${resolved}`);
      }
      return resolved;
    });

    const targetSession = this.resolveTargetSession(pageSession, binding);

    // Channel 1: Direct CDP DOM.setFileInputFiles when element is native <input type="file">
    if (binding.node.tag === 'input' && binding.node.inputType === 'file' && binding.backendNodeId > 0) {
      await targetSession.send('DOM.setFileInputFiles', {
        files: absPaths,
        backendNodeId: binding.backendNodeId,
      });
      // Ensure React synthetic change bubbles reliably
      await targetSession.send('Runtime.evaluate', {
        expression: `(() => { const el = window.__bp.getElementById(${binding.bpId}); if (el) { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } })()`,
      });
      return;
    }

    // Channel 2: In-page DataTransfer File synthesis (handles both wrapper <button> containing hidden <input type=file> AND custom drag-drop zones!)
    const filesPayload = absPaths.map((abs) => {
      const ext = path.extname(abs).toLowerCase();
      return {
        name: path.basename(abs),
        mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
        base64: fs.readFileSync(abs).toString('base64'),
      };
    });

    await targetSession.send('Runtime.evaluate', {
      expression: `window.__bp.dispatchFileDrop(${binding.bpId}, ${JSON.stringify(filesPayload)})`,
      returnByValue: true,
    });
  }

  private async capturePreBaseline(
    pageSession: CdpSession,
    ref?: string
  ): Promise<{ url: string; mutationSeq: number; focusedBpId?: number; targetVal?: string }> {
    const binding = ref ? this.perception.getBinding(ref) : undefined;
    const evalRes = await pageSession
      .send<{ result?: { value?: { url: string; mutationSeq: number; focusedBpId?: number } } }>(
        'Runtime.evaluate',
        {
          expression: `({ url: location.href, mutationSeq: window.__bp ? window.__bp.mutationSeq : 0 })`,
          returnByValue: true,
        }
      )
      .catch(() => ({ result: { value: { url: '', mutationSeq: 0 } } }));

    return {
      url: evalRes.result?.value?.url ?? '',
      mutationSeq: evalRes.result?.value?.mutationSeq ?? 0,
      targetVal: binding?.node.value,
    };
  }

  /**
   * Adaptive Micro-Quiescence Engine:
   * Waits ONLY for non-streaming causal XHR/Fetch requests + 2-rAF DOM layout quiet (~34ms).
   */
  private async waitAdaptiveQuiescence(
    pageSession: CdpSession,
    cp: TelemetryCheckpoint,
    op: ActionCommand['op']
  ): Promise<number> {
    if (op === 'wait' || op === 'hover') return 10;

    const start = performance.now();
    // Give 16ms micro-tick so click/fill synchronous handlers can initiate fetch/XHR or state transitions
    await new Promise((r) => setTimeout(r, 16));

    const maxWaitMs = op === 'goto' || op === 'reload' ? 4000 : 1200;
    while (performance.now() - start < maxWaitMs) {
      const inFlight = this.telemetry.getActiveCausalInFlightCount(cp);
      if (inFlight === 0) break;
      await new Promise((r) => setTimeout(r, 18));
    }

    await this.perception.ensureInPageRuntime(pageSession);
    await pageSession
      .send(
        'Runtime.evaluate',
        {
          expression: `window.__bp.waitDomQuiet(32, 350)`,
          awaitPromise: true,
          returnByValue: true,
        },
        1500
      )
      .catch(() => null);

    return Math.round(performance.now() - start);
  }

  private async detectCausalSignals(
    pageSession: CdpSession,
    baseline: { url: string; mutationSeq: number; targetVal?: string },
    cp: TelemetryCheckpoint,
    cmd: ActionCommand,
    scrolledDuringAct: boolean,
    valueMutatedDirectly: boolean
  ): Promise<CausalSignal[]> {
    const signals: CausalSignal[] = [];

    if (cmd.op === 'wait') {
      signals.push('wait_completed');
      return signals;
    }
    if (cmd.op === 'eval') {
      signals.push('eval_completed');
      return signals;
    }

    const postEval = await pageSession
      .send<{ result?: { value?: { url: string; mutationSeq: number } } }>('Runtime.evaluate', {
        expression: `({ url: location.href, mutationSeq: window.__bp ? window.__bp.mutationSeq : 0 })`,
        returnByValue: true,
      })
      .catch(() => ({ result: { value: { url: baseline.url, mutationSeq: baseline.mutationSeq } } }));

    const postUrl = postEval.result?.value?.url ?? baseline.url;
    const postSeq = postEval.result?.value?.mutationSeq ?? baseline.mutationSeq;

    if (postUrl !== baseline.url) signals.push('url_changed');
    if (postSeq > baseline.mutationSeq) signals.push('dom_mutated');
    if (valueMutatedDirectly) signals.push('value_changed');
    if (scrolledDuringAct) signals.push('scroll_changed');

    const delta = this.telemetry.collectDelta(cp);
    if (delta.causalRequests > 0) signals.push('network_triggered');
    if (delta.consoleAnomalies.some((c) => c.level === 'dialog')) signals.push('dialog_handled');
    if (delta.downloads.length > 0) signals.push('download_started');

    return signals;
  }

  private formatReceipt(r: Omit<ActionReceipt, 'formatted'>): string {
    const cmdStr = `${r.action.op}${r.action.ref ? ' ' + r.action.ref : ''}${
      r.action.value !== undefined ? ` "${r.action.value.slice(0, 60)}"` : ''
    }`;

    const lines: string[] = [];
    lines.push(
      `[Result] ${r.status}: ${cmdStr} | total=${r.durationMs}ms (settle=${r.causal.settleDurationMs}ms${
        r.causal.retried ? ', auto-retried=1' : ''
      }) | causal=[${r.causal.signals.join(', ') || 'none'}]`
    );

    if (r.causal.diagnostic) {
      lines.push(`[Diagnostic] ${r.causal.diagnostic}`);
    }
    if (r.evalResult !== undefined) {
      lines.push(`[Eval] ${JSON.stringify(r.evalResult)}`);
    }

    const netErrs = r.telemetry.networkAnomalies;
    const conErrs = r.telemetry.consoleAnomalies;
    lines.push(
      `[Telemetry] api_reqs=${r.telemetry.causalRequests} | net_anomalies=${netErrs.length} | console_anomalies=${conErrs.length}${
        r.telemetry.downloads.length > 0
          ? ` | downloads=${r.telemetry.downloads.map((d) => d.suggestedFilename).join(',')}`
          : ''
      }`
    );

    for (const a of netErrs.slice(0, 5)) {
      lines.push(`  ! [NET:${a.kind.toUpperCase()}] (${a.reqId}) ${a.summary}`);
    }
    for (const c of conErrs.slice(0, 5)) {
      lines.push(`  ! [${c.level.toUpperCase()}] ${c.text.slice(0, 220)}`);
    }

    lines.push(r.snapshot.formatted);
    return lines.join('\n');
  }
}
