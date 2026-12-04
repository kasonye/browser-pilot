import fs from 'node:fs';
import path from 'node:path';
import type { CdpMultiplexer, CdpSession } from '../cdp/multiplexer.js';
import type { TelemetryCheckpoint, TelemetryMonitor } from '../causal/telemetry.js';
import type { InternalNodeBinding, PerceptionEngine } from '../perception/fusion.js';
import { BpError } from '../protocol/errors.js';
import type {
  ActionCommand,
  ActionPace,
  ActionReceipt,
  CausalSignal,
  CausalVerification,
  ResolvedTargetMeta,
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

export interface PaceTimings {
  baseGlideMs: number;
  preClickPauseMs: number;
  pressHoldMs: number;
  postClickToTypeMs: number;
  charDelayMs: number;
  postComponentPauseMs: number;
  batchInterStepMs: number;
}

const PACE_PROFILES: Record<ActionPace, PaceTimings> = {
  fast: {
    baseGlideMs: 0,
    preClickPauseMs: 0,
    pressHoldMs: 0,
    postClickToTypeMs: 0,
    charDelayMs: 0,
    postComponentPauseMs: 0,
    batchInterStepMs: 0,
  },
  human: {
    baseGlideMs: 360,
    preClickPauseMs: 85,
    pressHoldMs: 55,
    postClickToTypeMs: 115,
    charDelayMs: 54,
    postComponentPauseMs: 240,
    batchInterStepMs: 180,
  },
  slow: {
    baseGlideMs: 560,
    preClickPauseMs: 140,
    pressHoldMs: 80,
    postClickToTypeMs: 180,
    charDelayMs: 85,
    postComponentPauseMs: 380,
    batchInterStepMs: 280,
  },
};

const sleepMs = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();

/**
 * Framework-Safe Physical Actuator + Human-Like Motion Choreography
 * + Adaptive Quiescence + Post-Action Causal Verifier.
 */
export class ActionActuator {
  private pace: ActionPace;
  private cursorPos = { x: 420, y: 260 };

  constructor(
    private readonly mux: CdpMultiplexer,
    private readonly perception: PerceptionEngine,
    private readonly telemetry: TelemetryMonitor,
    private readonly enableLiveHud = false,
    initialPace?: ActionPace
  ) {
    this.pace = initialPace ?? (enableLiveHud ? 'human' : 'fast');
  }

  setPace(pace: ActionPace): void {
    this.pace = pace;
  }

  getPace(): ActionPace {
    return this.pace;
  }

  getTimings(): PaceTimings {
    return PACE_PROFILES[this.pace];
  }

  getBatchInterStepDelayMs(): number {
    return PACE_PROFILES[this.pace].batchInterStepMs;
  }

  async execute(pageSession: CdpSession, cmd: ActionCommand): Promise<ActionReceipt> {
    const startTs = performance.now();
    await this.perception.ensureInPageRuntime(pageSession);

    const baseline = await this.capturePreBaseline(pageSession, cmd.ref);
    const telemetryCp = this.telemetry.createCheckpoint();

    let evalResult: unknown;
    let scrolledDuringAct = false;
    let valueMutatedDirectly = false;
    let resolvedTarget: ResolvedTargetMeta | undefined;
    let resolvedDestTarget: ResolvedTargetMeta | undefined;

    const toTargetMeta = (b: InternalNodeBinding): ResolvedTargetMeta => ({
      ref: b.ref,
      tag: b.node.tag,
      inputType: b.node.inputType,
      role: b.node.role,
      name: b.node.name,
      domId: b.node.domId,
      testId: b.node.testId,
      placeholder: b.node.placeholder,
      interactiveSource: b.node.interactiveSource,
      ordinal: b.node.ordinal,
    });

    const resolvePrimary = async (ref: string): Promise<InternalNodeBinding> => {
      const b = await this.resolveOrHealBinding(pageSession, ref);
      resolvedTarget = toTargetMeta(b);
      return b;
    };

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
            const binding = await resolvePrimary(cmd.ref);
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
          const timings = this.getTimings();
          if (cmd.ref) {
            const binding = await resolvePrimary(cmd.ref);
            await this.clickTarget(pageSession, binding, 'left', 1, `focus ${cmd.ref}`);
            await sleepMs(timings.postClickToTypeMs);
          }
          if (timings.charDelayMs > 0 && cmd.value.length > 0) {
            const stepSize = Math.max(1, Math.ceil(cmd.value.length / 48));
            for (let pos = 0; pos < cmd.value.length; pos += stepSize) {
              const chunk = cmd.value.slice(pos, pos + stepSize);
              await pageSession.send('Input.insertText', { text: chunk });
              if (pos + stepSize < cmd.value.length) {
                const jitter = Math.round((Math.random() - 0.5) * 14);
                await sleepMs(Math.max(18, timings.charDelayMs + jitter));
              }
            }
          } else {
            await pageSession.send('Input.insertText', { text: cmd.value });
          }
          if (cmd.submit) {
            await sleepMs(timings.preClickPauseMs);
            await this.dispatchKeyPress(pageSession, 'Enter');
          }
          await sleepMs(timings.postComponentPauseMs);
          break;
        }
        case 'fill':
        case 'select': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref`);
          if (cmd.value === undefined) throw new BpError('INVALID_PARAMS', `${cmd.op} requires value`);
          const timings = this.getTimings();
          const binding = await resolvePrimary(cmd.ref);
          this.ensureNotDisabled(binding);
          const targetSession = this.resolveTargetSession(pageSession, binding);

          const scrollCheck = await this.scrollAndVerifyTarget(pageSession, targetSession, binding);
          if (scrollCheck.scrolled) scrolledDuringAct = true;

          // Resolve exact fillable control box (forwarding <label> to its <input> so mouse clicks inside the input!)
          let clickX = scrollCheck.safePoint?.x ?? (scrollCheck.rect ? scrollCheck.rect.x + Math.min(34, scrollCheck.rect.width * 0.3) : 200);
          let clickY = scrollCheck.safePoint?.y ?? (scrollCheck.rect ? scrollCheck.rect.y + scrollCheck.rect.height / 2 : 200);
          let visualRect = scrollCheck.rect;
          let isNativeSelect = binding.node.tag === 'select';
          const isPortalCombobox =
            cmd.op === 'select' &&
            !isNativeSelect &&
            (binding.node.role === 'combobox' || binding.node.role === 'listbox');

          if (timings.baseGlideMs > 0) {
            const fillBoxRes = await targetSession
              .send<{
                result?: {
                  value?: {
                    x: number;
                    y: number;
                    rect: { x: number; y: number; width: number; height: number };
                    isNativeSelect: boolean;
                  } | null;
                };
              }>('Runtime.evaluate', {
                expression: `window.__bp?.resolveFillTargetBox(${binding.bpId})`,
                returnByValue: true,
              })
              .catch(() => null);
            const fb = fillBoxRes?.result?.value;
            if (fb && targetSession === pageSession) {
              clickX = fb.x;
              clickY = fb.y;
              visualRect = fb.rect;
              isNativeSelect = fb.isNativeSelect;
            }
          }

          const showHud = this.enableLiveHud || this.pace !== 'fast';
          let physicallyFocused = false;

          // Humanized Step 1 & 2: Visibly glide mouse along curved trajectory & physically click focus!
          // (Skip here only for custom Portal Combobox because executePortalComboboxSelect glides & clicks it directly)
          if (!isPortalCombobox && timings.baseGlideMs > 0) {
            const hudLabel =
              cmd.op === 'fill'
                ? `focus & type ${cmd.ref} "${cmd.value.slice(0, 22)}"`
                : `select ${cmd.ref} "${cmd.value.slice(0, 22)}"`;

            await this.glideMouseTrajectory(pageSession, clickX, clickY, hudLabel, visualRect);
            await sleepMs(timings.preClickPauseMs);

            if (showHud) {
              await this.emitHud(pageSession, clickX, clickY, hudLabel, visualRect, 'click');
            }

            // Physically click inside text inputs / contenteditable so real focus + blinking caret activate!
            // (On native <select>, avoid Win32 OS menu lockup while still showing click ripple + focus)
            if (!isNativeSelect) {
              await pageSession.send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: clickX,
                y: clickY,
                button: 'left',
                buttons: 1,
                clickCount: 1,
              });
              await sleepMs(timings.pressHoldMs);
              await pageSession.send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: clickX,
                y: clickY,
                button: 'left',
                buttons: 0,
                clickCount: 1,
              });
              physicallyFocused = true;
            }

            if (showHud && cmd.op === 'fill') {
              await this.emitHud(pageSession, clickX, clickY, hudLabel, visualRect, 'type');
            }
            await sleepMs(timings.postClickToTypeMs);
          } else if (showHud && visualRect) {
            void this.emitHud(
              pageSession,
              clickX,
              clickY,
              `${cmd.op} ${cmd.ref} "${cmd.value.slice(0, 22)}"`,
              visualRect,
              'type'
            );
          }

          const useHumanStream = cmd.op === 'fill' && timings.charDelayMs > 0;
          const syncRes = await targetSession.send<{
            result?: {
              value?: {
                ok: boolean;
                previousValue?: string;
                currentValue?: string;
                needsPortalSelect?: boolean;
                needsKeystrokeFallback?: boolean;
                reason?: string;
              };
            };
          }>('Runtime.evaluate', {
            expression: useHumanStream
              ? `window.__bp.syncValueHumanized(${binding.bpId}, ${JSON.stringify(cmd.value)}, ${timings.charDelayMs})`
              : `window.__bp.syncValue(${binding.bpId}, ${JSON.stringify(cmd.value)})`,
            awaitPromise: useHumanStream,
            returnByValue: true,
          });

          const syncInfo = syncRes.result?.value;

          if (syncInfo?.needsPortalSelect || (cmd.op === 'select' && !syncInfo?.ok && binding.node.tag !== 'select')) {
            await this.executePortalComboboxSelect(pageSession, targetSession, binding, cmd.value);
            valueMutatedDirectly = true;
          } else if (syncInfo?.needsKeystrokeFallback) {
            await this.executePhysicalKeystrokeFill(
              pageSession,
              targetSession,
              binding,
              cmd.value,
              physicallyFocused
            );
            valueMutatedDirectly = true;
          } else if (!syncInfo?.ok) {
            throw new BpError('INVALID_PARAMS', syncInfo?.reason ?? `Failed to ${cmd.op} ${cmd.ref}`);
          } else if (syncInfo.previousValue !== syncInfo.currentValue) {
            valueMutatedDirectly = true;
          }

          if (cmd.submit) {
            await sleepMs(timings.preClickPauseMs);
            await this.dispatchKeyPress(pageSession, 'Enter');
          }

          // Dwell briefly on completed component so the viewer clearly sees it finish before moving to the next!
          await sleepMs(timings.postComponentPauseMs);
          break;
        }
        case 'check':
        case 'uncheck': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref`);
          const binding = await resolvePrimary(cmd.ref);
          this.ensureNotDisabled(binding);
          const wantChecked = cmd.op === 'check';
          if (binding.node.states.checked !== wantChecked) {
            const sc = await this.clickTarget(pageSession, binding, 'left', 1, `${cmd.op} ${cmd.ref}`);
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
          const binding = await resolvePrimary(cmd.ref);
          if (cmd.op !== 'hover') this.ensureNotDisabled(binding);

          if (cmd.op === 'hover') {
            const timings = this.getTimings();
            const pt = await this.prepareClickCoordinates(pageSession, binding);
            if (pt.scrolled) scrolledDuringAct = true;
            if (timings.baseGlideMs > 0) {
              await this.glideMouseTrajectory(pageSession, pt.x, pt.y, `hover ${cmd.ref}`, pt.rect);
            } else if (this.enableLiveHud) {
              void this.emitHud(pageSession, pt.x, pt.y, `hover ${cmd.ref}`, pt.rect, 'move');
            }
            await pageSession.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: pt.x,
              y: pt.y,
            });
            await sleepMs(timings.preClickPauseMs);
          } else {
            // Auto-upgrade 'click' -> 'dblclick' on Turn #1 when target only binds a dblclick listener!
            const isDblClickOnly =
              cmd.op === 'click' &&
              Boolean(binding.node.triggers?.includes('dblclick')) &&
              !binding.node.triggers?.includes('click');
            if (isDblClickOnly) {
              cmd = { ...cmd, op: 'dblclick' };
            }

            const button = cmd.op === 'rightclick' ? 'right' : 'left';
            const clickCount = cmd.op === 'dblclick' ? 2 : 1;
            const sc = await this.clickTarget(
              pageSession,
              binding,
              button,
              clickCount,
              `${cmd.op} ${cmd.ref}${binding.node.name ? ` "${binding.node.name.slice(0, 24)}"` : ''}`
            );
            if (sc) scrolledDuringAct = true;
            await sleepMs(this.getTimings().postComponentPauseMs);
          }
          break;
        }
        case 'upload': {
          if (!cmd.ref) throw new BpError('INVALID_PARAMS', 'upload requires target element ref');
          const rawFiles = cmd.files && cmd.files.length > 0 ? cmd.files : cmd.value ? [cmd.value] : [];
          if (rawFiles.length === 0) {
            throw new BpError('INVALID_PARAMS', 'upload requires at least one file path in files[] or value');
          }
          await this.performFileUpload(
            pageSession,
            await resolvePrimary(cmd.ref),
            rawFiles
          );
          valueMutatedDirectly = true;
          break;
        }
        case 'scroll': {
          const dy = cmd.deltaY ?? (cmd.value === 'up' ? -450 : 450);
          const dx = cmd.deltaX ?? 0;
          let x = 600;
          let y = 450;
          if (cmd.ref) {
            const binding = await resolvePrimary(cmd.ref);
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
          const srcBinding = await resolvePrimary(cmd.ref);
          const dstBinding = await this.resolveOrHealBinding(pageSession, cmd.targetRef);
          resolvedDestTarget = toTargetMeta(dstBinding);
          const srcPt = await this.prepareClickCoordinates(pageSession, srcBinding);
          const dstPt = await this.prepareClickCoordinates(pageSession, dstBinding);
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
      ...(resolvedTarget ? { resolvedTarget } : {}),
      ...(resolvedDestTarget ? { resolvedDestTarget } : {}),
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

  private async resolveOrHealBinding(
    pageSession: CdpSession,
    ref: string
  ): Promise<InternalNodeBinding> {
    const existing = this.perception.getBinding(ref);
    if (existing) return existing;

    const healed = await this.perception.tryHealDetachedRef(this.mux, pageSession, ref);
    if (healed) return healed;

    throw new BpError('REF_NOT_FOUND', `Element ref "${ref}" not found in current page snapshot.`, {
      suggestion: 'Run observe (bp obs) first to obtain fresh element refs.',
    });
  }

  /**
   * Drives the in-page 60fps quadratic-Bezier cursor animation concurrently with spaced
   * real CDP mouseMoved events so hover states & human eye tracking work seamlessly!
   */
  private async glideMouseTrajectory(
    pageSession: CdpSession,
    toX: number,
    toY: number,
    label: string,
    rect?: { x: number; y: number; width: number; height: number }
  ): Promise<void> {
    const timings = this.getTimings();
    const fromX = this.cursorPos.x;
    const fromY = this.cursorPos.y;
    const dist = Math.hypot(toX - fromX, toY - fromY);

    if (timings.baseGlideMs <= 0) {
      this.cursorPos = { x: toX, y: toY };
      return;
    }

    // Fitts's-Law human duration: scales smoothly with screen distance (270ms short -> 620ms long in 'human')
    const scale = this.pace === 'slow' ? 1.45 : 1.0;
    const durationMs = Math.round(
      Math.min(640 * scale, Math.max(260 * scale, (175 + Math.sqrt(dist) * 14.5) * scale))
    );

    const animPromise = pageSession
      .send('Runtime.evaluate', {
        expression: `window.__bp?.animateCursorTrajectory(${Math.round(fromX)}, ${Math.round(
          fromY
        )}, ${Math.round(toX)}, ${Math.round(toY)}, ${durationMs}, ${JSON.stringify(label)}, ${
          rect ? JSON.stringify(rect) : 'undefined'
        })`,
        awaitPromise: true,
      })
      .catch(() => {});

    // Dispatch 4 intermediate physical mouseMoved waypoints along the trajectory for authentic :hover CSS
    const steps = 4;
    const stepWait = Math.floor(durationMs / steps);
    const waypointsTask = (async () => {
      for (let s = 1; s <= steps; s++) {
        await sleepMs(stepWait);
        const t = s / steps;
        const wx = Math.round(fromX + (toX - fromX) * t);
        const wy = Math.round(fromY + (toY - fromY) * t);
        await pageSession
          .send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: wx, y: wy })
          .catch(() => {});
      }
    })();

    await Promise.all([animPromise, waypointsTask]);
    this.cursorPos = { x: toX, y: toY };
  }

  private async emitHud(
    pageSession: CdpSession,
    x: number,
    y: number,
    label: string,
    rect?: { x: number; y: number; width: number; height: number },
    phase: 'move' | 'click' | 'type' = 'click',
    glideMs = 210
  ): Promise<void> {
    this.cursorPos = { x, y };
    await pageSession
      .send('Runtime.evaluate', {
        expression: `window.__bp?.showActionHud(${Number(x) || 0}, ${Number(y) || 0}, ${JSON.stringify(
          label
        )}, ${rect ? JSON.stringify(rect) : 'undefined'}, ${JSON.stringify(phase)}, ${Number(glideMs) || 60})`,
      })
      .catch(() => {});
  }

  private async executePortalComboboxSelect(
    pageSession: CdpSession,
    targetSession: CdpSession,
    binding: InternalNodeBinding,
    optionText: string
  ): Promise<void> {
    // 1. Open custom combobox dropdown if not already expanded
    if (binding.node.states.expanded !== true) {
      await this.clickTarget(pageSession, binding, 'left', 1, `open combobox ${binding.ref}`);
    }

    // 2. Poll up to 400ms for portal options to mount in DOM
    let foundOption: { found: boolean; x?: number; y?: number; matchedText?: string; reason?: string } = {
      found: false,
    };
    const deadline = Date.now() + 400;
    while (Date.now() < deadline) {
      const res = await targetSession.send<{ result?: { value?: typeof foundOption } }>(
        'Runtime.evaluate',
        {
          expression: `window.__bp.findPortalOption(${JSON.stringify(optionText)}, ${binding.bpId})`,
          returnByValue: true,
        }
      );
      if (res.result?.value?.found) {
        foundOption = res.result.value;
        break;
      }
      foundOption = res.result?.value ?? { found: false };
      await new Promise((r) => setTimeout(r, 25));
    }

    if (!foundOption.found || foundOption.x === undefined || foundOption.y === undefined) {
      throw new BpError(
        'INVALID_PARAMS',
        foundOption.reason ?? `Could not find option "${optionText}" in custom combobox ${binding.ref}`
      );
    }

    // 3. Click matched portal option physically
    const timings = this.getTimings();
    const showHud = this.enableLiveHud || this.pace !== 'fast';
    if (timings.baseGlideMs > 0) {
      await this.glideMouseTrajectory(
        pageSession,
        foundOption.x,
        foundOption.y,
        `select "${foundOption.matchedText}"`
      );
      await sleepMs(timings.preClickPauseMs);
    }
    if (showHud) {
      await this.emitHud(pageSession, foundOption.x, foundOption.y, `select "${foundOption.matchedText}"`, undefined, 'click');
    }
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: foundOption.x,
      y: foundOption.y,
    });
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: foundOption.x,
      y: foundOption.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleepMs(timings.pressHoldMs);
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: foundOption.x,
      y: foundOption.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  private async executePhysicalKeystrokeFill(
    pageSession: CdpSession,
    targetSession: CdpSession,
    binding: InternalNodeBinding,
    text: string,
    alreadyFocused = false
  ): Promise<void> {
    // Focus with a real physical click so masked inputs / custom datepickers initialize cursor state
    if (!alreadyFocused) {
      await this.clickTarget(pageSession, binding, 'left', 1, `focus ${binding.ref}`);
      await sleepMs(this.getTimings().postClickToTypeMs);
    }

    // Select All (Ctrl+A on Win/Linux, Meta+A on macOS) + Backspace
    const modBit = process.platform === 'darwin' ? 4 : 2;
    await pageSession.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      modifiers: modBit,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
    });
    await pageSession.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: modBit,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
    });
    await this.dispatchKeyPress(pageSession, 'Backspace');

    // Type character-by-character with full keyDown + char + keyUp events for keydown-driven masks
    const timings = this.getTimings();
    for (const ch of text) {
      const upperCode = ch.toUpperCase().charCodeAt(0);
      await pageSession.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: ch,
        text: ch,
        unmodifiedText: ch,
        windowsVirtualKeyCode: upperCode,
      });
      await pageSession.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ch,
        windowsVirtualKeyCode: upperCode,
      });
      if (timings.charDelayMs > 0) {
        await sleepMs(timings.charDelayMs);
      }
    }

    // Trigger blur/change commit on target
    await targetSession
      .send('Runtime.evaluate', {
        expression: `(() => { const el = window.__bp.getElementById(${binding.bpId}); if (el) { el.dispatchEvent(new Event('change', { bubbles: true })); } })()`,
      })
      .catch(() => {});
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
    pageSession: CdpSession,
    targetSession: CdpSession,
    binding: InternalNodeBinding
  ): Promise<{
    scrolled: boolean;
    safePoint?: { x: number; y: number };
    rect?: { x: number; y: number; width: number; height: number };
  }> {
    await this.perception.ensureInPageRuntime(targetSession);
    let res = await targetSession.send<{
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

    let info = res.result?.value;
    // Semantic Ref Self-Healing: if React unmounted & remounted the element right before actuation, heal once!
    if (!info?.ok) {
      const healed = await this.perception.tryHealDetachedRef(this.mux, pageSession, binding.ref);
      if (healed) {
        binding.bpId = healed.bpId;
        binding.backendNodeId = healed.backendNodeId;
        binding.node = healed.node;
        const healedSession = this.resolveTargetSession(pageSession, healed);
        res = await healedSession.send('Runtime.evaluate', {
          expression: `window.__bp.scrollElementIntoSafeView(${healed.bpId})`,
          returnByValue: true,
        });
        info = res.result?.value;
      }
    }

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

    // Apply OOP cross-origin iframe viewport offset when target lives in an out-of-process child frame
    let safePoint = info.safePoint;
    let rect = info.rect;
    if (targetSession !== pageSession && binding.node.box && info.rect) {
      const dx = binding.node.box.x - info.rect.x;
      const dy = binding.node.box.y - info.rect.y;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        rect = {
          x: info.rect.x + dx,
          y: info.rect.y + dy,
          width: info.rect.width,
          height: info.rect.height,
        };
        if (safePoint) {
          safePoint = { x: safePoint.x + dx, y: safePoint.y + dy };
        }
      }
    }

    return {
      scrolled: info.scrolled,
      safePoint,
      rect,
    };
  }

  private async prepareClickCoordinates(
    pageSession: CdpSession,
    binding: InternalNodeBinding
  ): Promise<{
    x: number;
    y: number;
    scrolled: boolean;
    rect?: { x: number; y: number; width: number; height: number };
  }> {
    const targetSession = this.resolveTargetSession(pageSession, binding);
    const check = await this.scrollAndVerifyTarget(pageSession, targetSession, binding);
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

    return { x: pt.x, y: pt.y, scrolled: check.scrolled, rect: check.rect };
  }

  private async clickTarget(
    pageSession: CdpSession,
    binding: InternalNodeBinding,
    button: 'left' | 'right',
    clickCount: number,
    hudLabel?: string
  ): Promise<boolean> {
    const timings = this.getTimings();
    const showHud = this.enableLiveHud || this.pace !== 'fast';
    const pt = await this.prepareClickCoordinates(pageSession, binding);

    if (timings.baseGlideMs > 0 && hudLabel) {
      await this.glideMouseTrajectory(pageSession, pt.x, pt.y, hudLabel, pt.rect);
      await sleepMs(timings.preClickPauseMs);
      if (showHud) {
        await this.emitHud(pageSession, pt.x, pt.y, hudLabel, pt.rect, 'click');
      }
    } else {
      if (showHud && hudLabel) {
        void this.emitHud(pageSession, pt.x, pt.y, hudLabel, pt.rect, 'click');
      }
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
      });
    }

    if (this.mux.isBiDi && clickCount === 2) {
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'dblclick',
        x: pt.x,
        y: pt.y,
        button,
        clickCount: 2,
      });
      return pt.scrolled;
    }

    for (let c = 1; c <= clickCount; c++) {
      if (c > 1) {
        await sleepMs(timings.pressHoldMs > 0 ? 40 : 0);
        if (showHud && hudLabel) {
          void this.emitHud(pageSession, pt.x, pt.y, hudLabel, pt.rect, 'click');
        }
      }
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pt.x,
        y: pt.y,
        button,
        buttons: button === 'left' ? 1 : 2,
        clickCount: c,
      });
      await sleepMs(timings.pressHoldMs);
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

    // Channel 1: Direct Native OS File Streaming (CDP DOM.setFileInputFiles on Chromium OR BiDi input.setFiles on Firefox!)
    if (binding.node.tag === 'input' && binding.node.inputType === 'file') {
      const nativeUploaded = await targetSession
        .send('DOM.setFileInputFiles', {
          files: absPaths,
          ...(binding.backendNodeId > 0 ? { backendNodeId: binding.backendNodeId } : { bpId: binding.bpId }),
        })
        .then(() => true)
        .catch(() => false);

      if (nativeUploaded) {
        // Ensure React synthetic change bubbles reliably
        await targetSession.send('Runtime.evaluate', {
          expression: `(() => { const el = window.__bp.getElementById(${binding.bpId}); if (el) { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } })()`,
        });
        return;
      }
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
