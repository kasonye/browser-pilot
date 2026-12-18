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
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  F1: { key: 'F1', code: 'F1', keyCode: 112 },
  F2: { key: 'F2', code: 'F2', keyCode: 113 },
  F3: { key: 'F3', code: 'F3', keyCode: 114 },
  F4: { key: 'F4', code: 'F4', keyCode: 115 },
  F5: { key: 'F5', code: 'F5', keyCode: 116 },
  F6: { key: 'F6', code: 'F6', keyCode: 117 },
  F7: { key: 'F7', code: 'F7', keyCode: 118 },
  F8: { key: 'F8', code: 'F8', keyCode: 119 },
  F9: { key: 'F9', code: 'F9', keyCode: 120 },
  F10: { key: 'F10', code: 'F10', keyCode: 121 },
  F11: { key: 'F11', code: 'F11', keyCode: 122 },
  F12: { key: 'F12', code: 'F12', keyCode: 123 },
};

const KEY_MAP_LOWER = new Map<string, KeySpec>(
  Object.entries(KEY_MAP).map(([k, v]) => [k.toLowerCase(), v])
);

const SHIFTED_ASCII_SYMBOLS = new Set('!@#$%^&*()_+{}|:"<>?~'.split(''));

export interface ParsedKeyCombo {
  modifiers: number; // CDP bitmask: Alt=1, Control=2, Meta=4, Shift=8
  key: string;
  code?: string;
  keyCode: number;
  text?: string;
}

/**
 * Parses single keys ("Enter", "Escape", "a") and modifier combos
 * ("Control+K", "Ctrl+Shift+P", "Shift+Tab", "Meta+A", "Alt+Enter").
 */
export function parseKeyCombo(raw: string): ParsedKeyCombo | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Support literal "+" key as well as combos like "Control+Shift+K"
  const tokens = trimmed === '+' ? ['+'] : trimmed.split('+').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return null;

  let modifiers = 0;
  const mainToken = tokens[tokens.length - 1];
  for (let i = 0; i < tokens.length - 1; i++) {
    const m = tokens[i].toLowerCase();
    if (m === 'alt' || m === 'option') modifiers |= 1;
    else if (m === 'control' || m === 'ctrl') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command' || m === 'super') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
  }

  const directSpec = KEY_MAP[mainToken] ?? KEY_MAP_LOWER.get(mainToken.toLowerCase());
  if (directSpec) {
    return {
      modifiers,
      key: directSpec.key,
      code: directSpec.code,
      keyCode: directSpec.keyCode,
      // Do not send char text when Ctrl/Alt/Meta shortcut is active
      text: (modifiers & 7) === 0 ? directSpec.text : undefined,
    };
  }

  if (mainToken.length === 1) {
    const ch = mainToken;
    const isLetter = /^[a-zA-Z]$/.test(ch);
    const isDigit = /^[0-9]$/.test(ch);
    const upper = ch.toUpperCase();
    const effectiveKey =
      isLetter && (modifiers & 8) === 0 && (modifiers & 7) !== 0 ? ch.toLowerCase() : ch;
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : undefined;
    return {
      modifiers,
      key: effectiveKey,
      code,
      keyCode: upper.charCodeAt(0),
      text: (modifiers & 7) === 0 ? effectiveKey : undefined,
    };
  }

  return null;
}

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
  private readonly defaultReadyTimeoutMs: number;

  constructor(
    private readonly mux: CdpMultiplexer,
    private readonly perception: PerceptionEngine,
    private readonly telemetry: TelemetryMonitor,
    private readonly enableLiveHud = false,
    initialPace?: ActionPace,
    defaultReadyTimeoutMs = 0
  ) {
    this.pace = initialPace ?? (enableLiveHud ? 'human' : 'fast');
    this.defaultReadyTimeoutMs = Math.max(0, defaultReadyTimeoutMs);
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

  async execute(
    pageSession: CdpSession,
    cmd: ActionCommand,
    execOptions?: { lightweightSnapshot?: boolean }
  ): Promise<ActionReceipt> {
    const startTs = performance.now();
    await this.perception.ensureInPageRuntime(pageSession);

    const baseline = await this.capturePreBaseline(pageSession, cmd.ref);
    const telemetryCp = this.telemetry.createCheckpoint();

    let evalResult: unknown;
    let scrolledDuringAct = false;
    let valueMutatedDirectly = false;
    let resolvedTarget: ResolvedTargetMeta | undefined;
    let resolvedDestTarget: ResolvedTargetMeta | undefined;
    let activeTargetSession: CdpSession = pageSession;
    let activeTargetContextId: number | undefined;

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
      ...(b.node.framePath ? { framePath: b.node.framePath } : {}),
    });

    const resolvePrimary = async (ref?: string): Promise<InternalNodeBinding> => {
      const readyTimeout = cmd.readyTimeoutMs ?? this.defaultReadyTimeoutMs;
      let b: InternalNodeBinding;
      if (ref) {
        b = await this.resolveOrHealBinding(pageSession, ref);
      } else if (cmd.target) {
        b = await this.resolveSemanticBinding(pageSession, cmd.target, readyTimeout);
        cmd = { ...cmd, ref: b.ref };
      } else {
        throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref or semantic target query`);
      }

      // Action-level short auto-wait if target is momentarily disabled or occluded
      if (readyTimeout > 0 && cmd.op !== 'hover' && (b.node.states.disabled || b.node.occluded)) {
        const deadline = Date.now() + readyTimeout;
        while (Date.now() < deadline && (b.node.states.disabled || b.node.occluded)) {
          await sleepMs(60);
          await this.perception.captureSnapshot(this.mux, pageSession, { full: true, lightweight: true });
          const refreshed = ref
            ? this.perception.getBinding(ref)
            : cmd.target
              ? this.perception.resolveSemanticTarget(cmd.target)
              : undefined;
          if (refreshed) b = refreshed;
        }
      }

      resolvedTarget = toTargetMeta(b);
      activeTargetSession = this.resolveTargetSession(pageSession, b);
      activeTargetContextId = b.contextId;
      if ((activeTargetSession !== pageSession || activeTargetContextId !== undefined) && baseline.targetMutationSeq === undefined) {
        await this.perception.ensureInPageRuntime(activeTargetSession, activeTargetContextId);
        const oopSeq = await activeTargetSession
          .send<{ result?: { value?: number } }>('Runtime.evaluate', {
            expression: 'window.__bp ? window.__bp.mutationSeq : 0',
            returnByValue: true,
            ...(activeTargetContextId !== undefined ? { contextId: activeTargetContextId } : {}),
          })
          .catch(() => null);
        baseline.targetMutationSeq = oopSeq?.result?.value ?? 0;
      }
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
          const hasCondition = Boolean(
            cmd.waitForText || cmd.waitForHidden || cmd.waitForUrl || cmd.waitForResponse
          );
          if (hasCondition) {
            await this.waitForConditions(pageSession, telemetryCp, cmd);
          } else {
            const ms = Math.min(30_000, Math.max(10, Number(cmd.value ?? 200)));
            await new Promise((r) => setTimeout(r, ms));
          }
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
          if (cmd.ref || cmd.target) {
            const binding = await resolvePrimary(cmd.ref);
            const targetSession = this.resolveTargetSession(pageSession, binding);
            await targetSession.send('Runtime.evaluate', {
              expression: `window.__bp.getElementById(${binding.bpId})?.focus()`,
              ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
            });
          }
          await this.dispatchKeyPress(pageSession, keyName);
          break;
        }
        case 'type': {
          if (cmd.value === undefined) throw new BpError('INVALID_PARAMS', 'type requires text in value');
          const timings = this.getTimings();
          if (cmd.ref || cmd.target) {
            const binding = await resolvePrimary(cmd.ref);
            await this.clickTarget(pageSession, binding, 'left', 1, `focus ${binding.ref}`);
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
          if (!cmd.ref && !cmd.target) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref or target`);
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
                ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
              })
              .catch(() => null);
            const fb = fillBoxRes?.result?.value;
            if (fb && targetSession === pageSession && !binding.crossOriginFrameId) {
              clickX = fb.x;
              clickY = fb.y;
              visualRect = fb.rect;
              isNativeSelect = fb.isNativeSelect;
            }
          }

          const showHud = this.enableLiveHud || this.pace !== 'fast';
          const safeHudValue = binding.node.inputType === 'password' ? '********' : cmd.value.slice(0, 22);
          let physicallyFocused = false;

          // Humanized Step 1 & 2: Visibly glide mouse along curved trajectory & physically click focus!
          // (Skip here only for custom Portal Combobox because executePortalComboboxSelect glides & clicks it directly)
          if (!isPortalCombobox && timings.baseGlideMs > 0) {
            const hudLabel =
              cmd.op === 'fill'
                ? `focus & type ${binding.ref} "${safeHudValue}"`
                : `select ${binding.ref} "${safeHudValue}"`;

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
              `${cmd.op} ${binding.ref} "${safeHudValue}"`,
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
                needsRichTextPaste?: boolean;
                reason?: string;
              };
            };
          }>('Runtime.evaluate', {
            expression: useHumanStream
              ? `window.__bp.syncValueHumanized(${binding.bpId}, ${JSON.stringify(cmd.value)}, ${timings.charDelayMs})`
              : `window.__bp.syncValue(${binding.bpId}, ${JSON.stringify(cmd.value)})`,
            awaitPromise: useHumanStream,
            returnByValue: true,
            ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
          });

          const syncInfo = syncRes.result?.value;

          if (syncInfo?.needsPortalSelect || (cmd.op === 'select' && !syncInfo?.ok && binding.node.tag !== 'select')) {
            await this.executePortalComboboxSelect(pageSession, targetSession, binding, cmd.value, cmd.timeoutMs);
            valueMutatedDirectly = true;
          } else if (syncInfo?.needsRichTextPaste) {
            await this.executeRichTextInsertFill(pageSession, targetSession, binding, cmd.value, physicallyFocused);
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
            throw new BpError('INVALID_PARAMS', syncInfo?.reason ?? `Failed to ${cmd.op} ${binding.ref}`);
          } else if (syncInfo.previousValue !== syncInfo.currentValue || syncInfo.currentValue === cmd.value) {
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
          if (!cmd.ref && !cmd.target) throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref or target`);
          const binding = await resolvePrimary(cmd.ref);
          this.ensureNotDisabled(binding);
          const wantChecked = cmd.op === 'check';
          if (binding.node.states.checked !== wantChecked) {
            const sc = await this.clickTarget(pageSession, binding, 'left', 1, `${cmd.op} ${binding.ref}`);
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
          // Coordinate fallback mode (Canvas / WebGL / PDF / SVG / Map interactions without DOM ref)
          if (!cmd.ref && !cmd.target && typeof cmd.x === 'number' && typeof cmd.y === 'number') {
            const pt = { x: cmd.x, y: cmd.y };
            const timings = this.getTimings();
            if (cmd.op === 'hover') {
              if (timings.baseGlideMs > 0) {
                await this.glideMouseTrajectory(pageSession, pt.x, pt.y, `hover (${pt.x},${pt.y})`);
              }
              await pageSession.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
              await sleepMs(timings.preClickPauseMs);
            } else {
              const button = cmd.op === 'rightclick' ? 'right' : 'left';
              const clickCount = cmd.op === 'dblclick' ? 2 : 1;
              await this.clickCoordinates(
                pageSession,
                pt.x,
                pt.y,
                button,
                clickCount,
                `${cmd.op} (${Math.round(pt.x)},${Math.round(pt.y)})`
              );
              await sleepMs(timings.postComponentPauseMs);
            }
            break;
          }

          if (!cmd.ref && !cmd.target) {
            throw new BpError('INVALID_PARAMS', `${cmd.op} requires target element ref, semantic target, or (x, y) coordinates`);
          }
          const binding = await resolvePrimary(cmd.ref);
          if (cmd.op !== 'hover') this.ensureNotDisabled(binding);

          if (cmd.op === 'hover') {
            const timings = this.getTimings();
            const pt = await this.prepareClickCoordinates(pageSession, binding);
            if (pt.scrolled) scrolledDuringAct = true;
            if (timings.baseGlideMs > 0) {
              await this.glideMouseTrajectory(pageSession, pt.x, pt.y, `hover ${binding.ref}`, pt.rect);
            } else if (this.enableLiveHud) {
              void this.emitHud(pageSession, pt.x, pt.y, `hover ${binding.ref}`, pt.rect, 'move');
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
              `${cmd.op} ${binding.ref}${binding.node.name ? ` "${binding.node.name.slice(0, 24)}"` : ''}`
            );
            if (sc) scrolledDuringAct = true;
            await sleepMs(this.getTimings().postComponentPauseMs);
          }
          break;
        }
        case 'upload': {
          if (!cmd.ref && !cmd.target) throw new BpError('INVALID_PARAMS', 'upload requires target element ref or target');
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
          if (cmd.scrollToFind) {
            const containerBinding = cmd.ref ? await resolvePrimary(cmd.ref) : undefined;
            const res = await pageSession.send<{
              result?: { value?: { found: boolean; stepsScrolled: number; matchedText?: string } };
            }>('Runtime.evaluate', {
              expression: `window.__bp.scrollToFind(${JSON.stringify(cmd.scrollToFind)}, ${
                containerBinding ? containerBinding.bpId : 'undefined'
              }, ${cmd.scrollMaxSteps ?? 60})`,
              awaitPromise: true,
              returnByValue: true,
            });
            evalResult = res.result?.value;
            scrolledDuringAct = true;
            break;
          }
          const dy = cmd.deltaY ?? (cmd.value === 'up' ? -450 : 450);
          const dx = cmd.deltaX ?? 0;
          let x = cmd.x ?? 600;
          let y = cmd.y ?? 450;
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
          let srcPt: { x: number; y: number };
          let dstPt: { x: number; y: number };
          let srcBinding: InternalNodeBinding | undefined;
          let dstBinding: InternalNodeBinding | undefined;
          if (
            typeof cmd.x === 'number' &&
            typeof cmd.y === 'number' &&
            typeof cmd.targetX === 'number' &&
            typeof cmd.targetY === 'number'
          ) {
            srcPt = { x: cmd.x, y: cmd.y };
            dstPt = { x: cmd.targetX, y: cmd.targetY };
          } else {
            if (!cmd.ref || !cmd.targetRef) {
              throw new BpError('INVALID_PARAMS', 'drag requires ref + targetRef (or x/y + targetX/targetY)');
            }
            srcBinding = await resolvePrimary(cmd.ref);
            dstBinding = await this.resolveOrHealBinding(pageSession, cmd.targetRef);
            resolvedDestTarget = toTargetMeta(dstBinding);
            srcPt = await this.prepareClickCoordinates(pageSession, srcBinding);
            dstPt = await this.prepareClickCoordinates(pageSession, dstBinding);
          }

          const preDragMutSeq = srcBinding
            ? (
                await pageSession
                  .send<{ result?: { value?: number } }>('Runtime.evaluate', {
                    expression: 'window.__bp ? window.__bp.mutationSeq : 0',
                    returnByValue: true,
                  })
                  .catch(() => null)
              )?.result?.value ?? 0
            : 0;

          await pageSession.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: srcPt.x, y: srcPt.y });
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: srcPt.x,
            y: srcPt.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          });
          // Smooth 6-step pointer interpolation so pointer-based libraries (dnd-kit, SortableJS, sliders) reliably activate
          const dragSteps = 6;
          for (let s = 1; s <= dragSteps; s++) {
            const t = s / dragSteps;
            await pageSession.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: Math.round(srcPt.x + (dstPt.x - srcPt.x) * t),
              y: Math.round(srcPt.y + (dstPt.y - srcPt.y) * t),
              buttons: 1,
            });
            await sleepMs(10);
          }
          await pageSession.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: dstPt.x,
            y: dstPt.y,
            button: 'left',
            buttons: 0,
            clickCount: 1,
          });

          // HTML5 native Drag-and-Drop fallback: if source is draggable="true" and pointer drag caused 0 DOM mutations
          // (common in headless Chromium / Firefox BiDi where synthetic pointer events don't open OS drag sessions),
          // dispatch a full HTML5 DragEvent sequence with shared DataTransfer!
          if (srcBinding && dstBinding && srcBinding.node.triggers?.includes('drag')) {
            await sleepMs(20);
            const postDragMutSeq =
              (
                await pageSession
                  .send<{ result?: { value?: number } }>('Runtime.evaluate', {
                    expression: 'window.__bp ? window.__bp.mutationSeq : 0',
                    returnByValue: true,
                  })
                  .catch(() => null)
              )?.result?.value ?? preDragMutSeq;
            if (postDragMutSeq === preDragMutSeq) {
              const targetSession = this.resolveTargetSession(pageSession, srcBinding);
              await targetSession
                .send('Runtime.evaluate', {
                  expression: `window.__bp?.dispatchHtml5DragDrop(${srcBinding.bpId}, ${dstBinding.bpId})`,
                  returnByValue: true,
                })
                .catch(() => {});
            }
          }
          break;
        }
      }
    };

    await performRawAction();

    // Adaptive Quiescence Settle (immune to SSE / WebSocket streams)
    let settleMs = await this.waitAdaptiveQuiescence(pageSession, telemetryCp, cmd.op);
    let signals = await this.detectCausalSignals(
      pageSession,
      activeTargetSession,
      activeTargetContextId,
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
    // cross React hydration/animation gap (65ms) and perform ONE automatic precision retry
    // (unless caller explicitly requested single-shot via noRetry)!
    if (requiresEffect && signals.length === 0 && !cmd.noRetry) {
      retried = true;
      await new Promise((r) => setTimeout(r, 65));
      await performRawAction();
      settleMs += await this.waitAdaptiveQuiescence(pageSession, telemetryCp, cmd.op);
      signals = await this.detectCausalSignals(
        pageSession,
        activeTargetSession,
        activeTargetContextId,
        baseline,
        telemetryCp,
        cmd,
        scrolledDuringAct,
        valueMutatedDirectly
      );
    }

    await this.telemetry.flushPendingBodyInspections(150);
    const telemetryDelta = this.telemetry.collectDelta(telemetryCp);
    const snapshot = await this.perception.captureSnapshot(this.mux, pageSession, {
      lightweight: execOptions?.lightweightSnapshot,
    });

    // Check snapshot delta as an additional causal proof (e.g. iframe mutation or ARIA state flip),
    // excluding pure focus/blur shifts so dead no-op buttons never produce false-positive OK receipts!
    const hasMeaningfulDelta =
      snapshot.delta &&
      (snapshot.delta.added.length > 0 ||
        snapshot.delta.removedRefs.length > 0 ||
        snapshot.delta.changed.some((c) => c.changes.some((ch) => ch !== 'focused' && ch !== 'blurred')));
    if (signals.length === 0 && hasMeaningfulDelta) {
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

  private async resolveSemanticBinding(
    pageSession: CdpSession,
    target: NonNullable<ActionCommand['target']>,
    readyTimeoutMs = 0
  ): Promise<InternalNodeBinding> {
    let found = this.perception.resolveSemanticTarget(target);
    if (found) return found;

    const deadline = Date.now() + Math.max(0, readyTimeoutMs);
    do {
      await this.perception.captureSnapshot(this.mux, pageSession, { full: true, lightweight: true });
      found = this.perception.resolveSemanticTarget(target);
      if (found) return found;
      if (Date.now() < deadline) await sleepMs(60);
    } while (Date.now() < deadline);

    throw new BpError(
      'REF_NOT_FOUND',
      `Semantic target ${JSON.stringify(target)} not found in current page snapshot.`,
      { suggestion: 'Run observe (bp obs) to verify the element role/name or increase readyTimeoutMs.' }
    );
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
    optionText: string,
    timeoutMs?: number
  ): Promise<void> {
    // 1. Open custom combobox dropdown if not already expanded
    if (binding.node.states.expanded !== true) {
      await this.clickTarget(pageSession, binding, 'left', 1, `open combobox ${binding.ref}`);
    }

    // 2. Poll up to timeoutMs (default 2000ms) for portal options to mount in DOM (early exit in ~25ms for local portals!).
    // If not visible after ~140ms and the combobox has a searchable <input> (AntD showSearch / MUI Autocomplete),
    // automatically type the query to trigger local/async filtering!
    let foundOption: { found: boolean; x?: number; y?: number; matchedText?: string; reason?: string } = {
      found: false,
    };
    let triedSearchInput = false;
    const pollStart = Date.now();
    const effectiveWaitMs = Math.min(30_000, Math.max(1500, timeoutMs ?? 2000));
    const deadline = pollStart + effectiveWaitMs;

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

      if (!triedSearchInput && Date.now() - pollStart >= 140) {
        triedSearchInput = true;
        const searchProbe = await targetSession
          .send<{ result?: { value?: { found: boolean; inputBpId?: number } } }>('Runtime.evaluate', {
            expression: `window.__bp.findPortalSearchInput(${binding.bpId})`,
            returnByValue: true,
          })
          .catch(() => null);
        if (searchProbe?.result?.value?.found && searchProbe.result.value.inputBpId) {
          await targetSession
            .send('Runtime.evaluate', {
              expression: `window.__bp.syncValue(${searchProbe.result.value.inputBpId}, ${JSON.stringify(optionText)})`,
              returnByValue: true,
            })
            .catch(() => {});
        }
      }

      await new Promise((r) => setTimeout(r, 25));
    }

    if (!foundOption.found || foundOption.x === undefined || foundOption.y === undefined) {
      throw new BpError(
        'INVALID_PARAMS',
        foundOption.reason ?? `Could not find option "${optionText}" in custom combobox ${binding.ref}`
      );
    }

    // Apply live OOP cross-origin iframe offset if combobox lives inside an OOP iframe
    let optX = foundOption.x;
    let optY = foundOption.y;
    if (targetSession !== pageSession) {
      const oopOffset = await this.perception.resolveOopIframeOffset(pageSession, targetSession);
      if (oopOffset) {
        optX = Math.round((optX + oopOffset.x) * 10) / 10;
        optY = Math.round((optY + oopOffset.y) * 10) / 10;
      }
    }

    // 3. Click matched portal option physically
    const timings = this.getTimings();
    const showHud = this.enableLiveHud || this.pace !== 'fast';
    if (timings.baseGlideMs > 0) {
      await this.glideMouseTrajectory(
        pageSession,
        optX,
        optY,
        `select "${foundOption.matchedText}"`
      );
      await sleepMs(timings.preClickPauseMs);
    }
    if (showHud) {
      await this.emitHud(pageSession, optX, optY, `select "${foundOption.matchedText}"`, undefined, 'click');
    }
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: optX,
      y: optY,
    });
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: optX,
      y: optY,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleepMs(timings.pressHoldMs);
    await pageSession.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: optX,
      y: optY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  private async selectAllTargetText(
    pageSession: CdpSession,
    targetSession: CdpSession,
    binding: InternalNodeBinding
  ): Promise<void> {
    // 1. Deterministic DOM selection works identically across macOS, Linux & Windows (Chromium CDP + Firefox BiDi)
    //    because synthetic CDP Meta+A on macOS bypasses Cocoa AppKit's selectAll: responder without commands!
    await targetSession
      .send('Runtime.evaluate', {
        expression: `(() => {
          const el = window.__bp?.getElementById(${binding.bpId});
          if (!el) return;
          el.focus?.();
          if (typeof el.select === 'function') {
            el.select();
          } else {
            const doc = el.ownerDocument || document;
            const sel = doc.defaultView?.getSelection?.();
            if (sel) {
              const range = doc.createRange();
              range.selectNodeContents(el);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
        })()`,
        ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
      })
      .catch(() => {});

    // 2. Also send native Select-All shortcut with Blink editing command `selectAll` for custom editors (Monaco/CodeMirror)
    const modBit = process.platform === 'darwin' ? 4 : 2;
    await pageSession.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      modifiers: modBit,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      ...(this.mux.isBiDi ? {} : { commands: ['selectAll'] }),
    });
    await pageSession.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: modBit,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
    });
  }

  /**
   * Physical Select-All + Backspace + Input.insertText flow for structured rich-text editors
   * (ProseMirror / TipTap / Slate / Lexical / CodeMirror / Monaco) whose internal state breaks
   * if mutated via `el.innerText = value`.
   */
  private async executeRichTextInsertFill(
    pageSession: CdpSession,
    targetSession: CdpSession,
    binding: InternalNodeBinding,
    text: string,
    alreadyFocused = false
  ): Promise<void> {
    if (!alreadyFocused) {
      await this.clickTarget(pageSession, binding, 'left', 1, `focus editor ${binding.ref}`);
      await sleepMs(this.getTimings().postClickToTypeMs);
    }

    await this.selectAllTargetText(pageSession, targetSession, binding);
    await this.dispatchKeyPress(pageSession, 'Backspace');

    if (text.length > 0) {
      const timings = this.getTimings();
      if (timings.charDelayMs > 0) {
        const stepSize = Math.max(1, Math.ceil(text.length / 48));
        for (let pos = 0; pos < text.length; pos += stepSize) {
          await pageSession.send('Input.insertText', { text: text.slice(pos, pos + stepSize) });
          if (pos + stepSize < text.length) await sleepMs(timings.charDelayMs);
        }
      } else {
        await pageSession.send('Input.insertText', { text });
      }
    }

    await targetSession
      .send('Runtime.evaluate', {
        expression: `(() => { const el = window.__bp.getElementById(${binding.bpId}); if (el) { el.dispatchEvent(new Event('change', { bubbles: true })); } })()`,
        ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
      })
      .catch(() => {});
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

    // Select All (cross-OS macOS/Linux/Windows safe) + Backspace
    await this.selectAllTargetText(pageSession, targetSession, binding);
    await this.dispatchKeyPress(pageSession, 'Backspace');

    // Type character-by-character: ASCII uses full keyDown/keyUp for keydown-driven masks;
    // non-ASCII (CJK / Emoji / Unicode) uses Input.insertText so characters are never dropped!
    const timings = this.getTimings();
    for (const ch of text) {
      const codePoint = ch.codePointAt(0) ?? 0;
      if (codePoint > 127) {
        await pageSession.send('Input.insertText', { text: ch });
      } else {
        const isShifted = (ch >= 'A' && ch <= 'Z') || SHIFTED_ASCII_SYMBOLS.has(ch);
        const upperCode = ch.toUpperCase().charCodeAt(0);
        await pageSession.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          modifiers: isShifted ? 8 : 0,
          key: ch,
          text: ch,
          unmodifiedText: ch,
          windowsVirtualKeyCode: upperCode,
        });
        await pageSession.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          modifiers: isShifted ? 8 : 0,
          key: ch,
          windowsVirtualKeyCode: upperCode,
        });
      }
      if (timings.charDelayMs > 0) {
        await sleepMs(timings.charDelayMs);
      }
    }

    // Trigger blur/change commit on target
    await targetSession
      .send('Runtime.evaluate', {
        expression: `(() => { const el = window.__bp.getElementById(${binding.bpId}); if (el) { el.dispatchEvent(new Event('change', { bubbles: true })); } })()`,
        ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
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
    const isRemoteFrame = targetSession !== pageSession || Boolean(binding.crossOriginFrameId);
    let parentScrolled = false;
    if (isRemoteFrame) {
      const ownerFrameId = binding.crossOriginFrameId ?? targetSession.targetInfo?.targetId;
      const ownerFrameUrl = targetSession !== pageSession ? targetSession.targetInfo?.url : undefined;
      parentScrolled = await this.perception.scrollFrameOwnerIntoView(
        pageSession,
        ownerFrameId,
        ownerFrameUrl
      );
    }

    const ctxParam = binding.contextId !== undefined ? { contextId: binding.contextId } : {};
    await this.perception.ensureInPageRuntime(targetSession, binding.contextId);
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
      ...ctxParam,
    });

    let info = res.result?.value;
    // Semantic Ref Self-Healing: if React unmounted & remounted the element right before actuation, heal once!
    if (!info?.ok) {
      const healed = await this.perception.tryHealDetachedRef(this.mux, pageSession, binding.ref);
      if (healed) {
        binding.bpId = healed.bpId;
        binding.backendNodeId = healed.backendNodeId;
        binding.cdpSessionId = healed.cdpSessionId;
        binding.contextId = healed.contextId;
        binding.crossOriginFrameId = healed.crossOriginFrameId;
        binding.node = healed.node;
        const healedSession = this.resolveTargetSession(pageSession, healed);
        await this.perception.ensureInPageRuntime(healedSession, healed.contextId);
        res = await healedSession.send('Runtime.evaluate', {
          expression: `window.__bp.scrollElementIntoSafeView(${healed.bpId})`,
          returnByValue: true,
          ...(healed.contextId !== undefined ? { contextId: healed.contextId } : {}),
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

    // Apply accurate live OOP / same-process cross-origin iframe viewport offset (safe even after scrolling!)
    let safePoint = info.safePoint;
    let rect = info.rect;
    if (isRemoteFrame && info.rect) {
      const oopOffset =
        targetSession !== pageSession
          ? await this.perception.resolveOopIframeOffset(pageSession, targetSession)
          : await this.perception.resolveFrameOwnerOffset(pageSession, binding.crossOriginFrameId);
      if (oopOffset && (Math.abs(oopOffset.x) > 0.5 || Math.abs(oopOffset.y) > 0.5)) {
        rect = {
          x: Math.round((info.rect.x + oopOffset.x) * 10) / 10,
          y: Math.round((info.rect.y + oopOffset.y) * 10) / 10,
          width: info.rect.width,
          height: info.rect.height,
        };
        if (safePoint) {
          safePoint = {
            x: Math.round((safePoint.x + oopOffset.x) * 10) / 10,
            y: Math.round((safePoint.y + oopOffset.y) * 10) / 10,
          };
        }
      }
    }

    return {
      scrolled: info.scrolled || parentScrolled,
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

    // Pre-flight CDP DOM.getNodeForLocation verification: catch compositor/dialog occlusions that appeared after scan
    if (!this.mux.isBiDi && binding.backendNodeId > 0 && targetSession === pageSession) {
      const hitRes = await pageSession
        .send<{ backendNodeId?: number }>('DOM.getNodeForLocation', {
          x: Math.round(pt.x),
          y: Math.round(pt.y),
          includeUserAgentShadowDOM: false,
        })
        .catch(() => null);
      if (hitRes?.backendNodeId && hitRes.backendNodeId !== binding.backendNodeId) {
        const hitNode = this.perception
          .getLastNodes()
          .find((n) => n.backendNodeId === hitRes.backendNodeId);
        if (
          hitNode &&
          hitNode.ref !== binding.ref &&
          (hitNode.role === 'dialog' || hitNode.role === 'alertdialog') &&
          binding.node.parentRef !== hitNode.ref
        ) {
          throw new BpError(
            'ELEMENT_OCCLUDED',
            `Pre-flight hit-test at (${Math.round(pt.x)}, ${Math.round(pt.y)}) hit blocking ${hitNode.role} (${hitNode.ref}) instead of ${binding.ref}.`,
            { suggestion: 'Close or interact with the active modal/dialog first.' }
          );
        }
      }
    }

    return { x: pt.x, y: pt.y, scrolled: check.scrolled, rect: check.rect };
  }

  private async clickCoordinates(
    pageSession: CdpSession,
    x: number,
    y: number,
    button: 'left' | 'right',
    clickCount: number,
    hudLabel?: string,
    rect?: { x: number; y: number; width: number; height: number }
  ): Promise<void> {
    const timings = this.getTimings();
    const showHud = this.enableLiveHud || this.pace !== 'fast';

    if (timings.baseGlideMs > 0 && hudLabel) {
      await this.glideMouseTrajectory(pageSession, x, y, hudLabel, rect);
      await sleepMs(timings.preClickPauseMs);
      if (showHud) {
        await this.emitHud(pageSession, x, y, hudLabel, rect, 'click');
      }
    } else {
      if (showHud && hudLabel) {
        void this.emitHud(pageSession, x, y, hudLabel, rect, 'click');
      }
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
      });
    }

    if (this.mux.isBiDi && clickCount === 2) {
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'dblclick',
        x,
        y,
        button,
        clickCount: 2,
      });
      return;
    }

    for (let c = 1; c <= clickCount; c++) {
      if (c > 1) {
        await sleepMs(timings.pressHoldMs > 0 ? 40 : 0);
        if (showHud && hudLabel) {
          void this.emitHud(pageSession, x, y, hudLabel, rect, 'click');
        }
      }
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons: button === 'left' ? 1 : 2,
        clickCount: c,
      });
      await sleepMs(timings.pressHoldMs);
      await pageSession.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        buttons: 0,
        clickCount: c,
      });
    }
  }

  private async clickTarget(
    pageSession: CdpSession,
    binding: InternalNodeBinding,
    button: 'left' | 'right',
    clickCount: number,
    hudLabel?: string
  ): Promise<boolean> {
    const pt = await this.prepareClickCoordinates(pageSession, binding);
    await this.clickCoordinates(pageSession, pt.x, pt.y, button, clickCount, hudLabel, pt.rect);
    return pt.scrolled;
  }

  private async dispatchKeyPress(pageSession: CdpSession, keyName: string): Promise<void> {
    const parsed = parseKeyCombo(keyName);
    if (!parsed) return;

    const useRawKeyDown = Boolean(parsed.text) || (parsed.modifiers & 7) !== 0;
    await pageSession.send('Input.dispatchKeyEvent', {
      type: useRawKeyDown ? 'rawKeyDown' : 'keyDown',
      modifiers: parsed.modifiers,
      key: parsed.key,
      ...(parsed.code ? { code: parsed.code } : {}),
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
    });
    if (parsed.text) {
      await pageSession.send('Input.dispatchKeyEvent', {
        type: 'char',
        modifiers: parsed.modifiers,
        text: parsed.text,
        unmodifiedText: parsed.text,
        key: parsed.key,
        ...(parsed.code ? { code: parsed.code } : {}),
        windowsVirtualKeyCode: parsed.keyCode,
      });
    }
    await pageSession.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: parsed.modifiers,
      key: parsed.key,
      ...(parsed.code ? { code: parsed.code } : {}),
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
    });
  }

  /**
   * Conditional Wait Engine: polls locally at ~45ms intervals until ALL specified conditions
   * (waitForText / waitForHidden / waitForUrl / waitForResponse) hold true, eliminating wasteful
   * multi-turn LLM polling loops.
   */
  private async waitForConditions(
    pageSession: CdpSession,
    cp: TelemetryCheckpoint,
    cmd: ActionCommand
  ): Promise<void> {
    const timeoutMs = Math.min(60_000, Math.max(200, cmd.timeoutMs ?? 15_000));
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      let ok = true;

      if (cmd.waitForResponse) {
        if (!this.telemetry.hasCompletedResponseMatching(cp, cmd.waitForResponse)) {
          ok = false;
        }
      }

      if (ok && (cmd.waitForUrl || cmd.waitForText || cmd.waitForHidden)) {
        const expr = `({
          url: location.href,
          hasText: ${
            cmd.waitForText
              ? `(window.__bp?.hasVisibleText ? window.__bp.hasVisibleText(${JSON.stringify(cmd.waitForText)}) : (document.body?.innerText || '').toLowerCase().includes(${JSON.stringify(cmd.waitForText.toLowerCase())}))`
              : 'true'
          },
          hasHidden: ${
            cmd.waitForHidden
              ? `(window.__bp?.hasVisibleText ? window.__bp.hasVisibleText(${JSON.stringify(cmd.waitForHidden)}) : (document.body?.innerText || '').toLowerCase().includes(${JSON.stringify(cmd.waitForHidden.toLowerCase())}))`
              : 'false'
          }
        })`;
        const probe = await pageSession
          .send<{ result?: { value?: { url: string; hasText: boolean; hasHidden: boolean } } }>('Runtime.evaluate', {
            expression: expr,
            returnByValue: true,
          })
          .catch(() => null);
        const curUrl = probe?.result?.value?.url ?? '';
        let hasText = Boolean(probe?.result?.value?.hasText);
        let hasHidden = Boolean(probe?.result?.value?.hasHidden);

        // Also check attached OOP child iframes belonging to this page when searching for text
        if ((cmd.waitForText && !hasText) || (cmd.waitForHidden && !hasHidden)) {
          const childFrames = this.mux.getChildFrameSessions(pageSession.sessionId);
          for (const cf of childFrames) {
            const offset = await this.perception.resolveOopIframeOffset(pageSession, cf).catch(() => null);
            if (!offset) continue;
            const cfProbe = await cf
              .send<{ result?: { value?: { hasText: boolean; hasHidden: boolean } } }>('Runtime.evaluate', {
                expression: `({
                  hasText: ${cmd.waitForText ? `(window.__bp?.hasVisibleText ? window.__bp.hasVisibleText(${JSON.stringify(cmd.waitForText)}) : (document.body?.innerText || '').toLowerCase().includes(${JSON.stringify(cmd.waitForText.toLowerCase())}))` : 'false'},
                  hasHidden: ${cmd.waitForHidden ? `(window.__bp?.hasVisibleText ? window.__bp.hasVisibleText(${JSON.stringify(cmd.waitForHidden)}) : (document.body?.innerText || '').toLowerCase().includes(${JSON.stringify(cmd.waitForHidden.toLowerCase())}))` : 'false'}
                })`,
                returnByValue: true,
              })
              .catch(() => null);
            if (cfProbe?.result?.value?.hasText) hasText = true;
            if (cfProbe?.result?.value?.hasHidden) hasHidden = true;
          }
        }

        if (cmd.waitForUrl && !curUrl.includes(cmd.waitForUrl)) ok = false;
        if (cmd.waitForText && !hasText) ok = false;
        if (cmd.waitForHidden && hasHidden) ok = false;
      }

      if (ok) return;
      await sleepMs(45);
    }

    const unmet: string[] = [];
    if (cmd.waitForText) unmet.push(`waitForText="${cmd.waitForText}"`);
    if (cmd.waitForHidden) unmet.push(`waitForHidden="${cmd.waitForHidden}"`);
    if (cmd.waitForUrl) unmet.push(`waitForUrl="${cmd.waitForUrl}"`);
    if (cmd.waitForResponse) unmet.push(`waitForResponse="${cmd.waitForResponse}"`);

    throw new BpError(
      'CDP_TIMEOUT',
      `Conditional wait timed out after ${timeoutMs}ms waiting for: ${unmet.join(', ')}`,
      { suggestion: 'Increase timeoutMs or inspect the current page state via bp obs / bp net.' }
    );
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

    // Channel 2 (Chromium CDP): Intercept dynamic detached <input type="file"> file chooser triggered by button click!
    const hasNestedInput = await targetSession
      .send<{ result?: { value?: boolean } }>('Runtime.evaluate', {
        expression: `(() => { const el = window.__bp.getElementById(${binding.bpId}); return Boolean(el && el.querySelector && el.querySelector('input[type="file"]')); })()`,
        returnByValue: true,
      })
      .then((r) => Boolean(r.result?.value))
      .catch(() => false);

    if (!this.mux.isBiDi && !hasNestedInput) {
      let intercepted = false;
      await targetSession
        .send('Page.setInterceptFileChooserDialog', { enabled: true })
        .catch(() => {});
      try {
        const chooserPromise = new Promise<{ backendNodeId?: number } | null>((resolve) => {
          const timer = setTimeout(() => {
            targetSession.removeListener('Page.fileChooserOpened', onChooser);
            resolve(null);
          }, 220);
          const onChooser = (params: any) => {
            clearTimeout(timer);
            resolve({ backendNodeId: params?.backendNodeId });
          };
          targetSession.once('Page.fileChooserOpened', onChooser);
        });

        await this.clickTarget(pageSession, binding, 'left', 1, `upload chooser ${binding.ref}`);
        const chooser = await chooserPromise;
        if (chooser?.backendNodeId) {
          await targetSession.send('DOM.setFileInputFiles', {
            files: absPaths,
            backendNodeId: chooser.backendNodeId,
          });
          intercepted = true;
        }
      } catch {
        // Fall through to Channel 3 DataTransfer synthesis
      } finally {
        await targetSession
          .send('Page.setInterceptFileChooserDialog', { enabled: false })
          .catch(() => {});
      }
      if (intercepted) return;
    }

    // Channel 3: In-page DataTransfer File synthesis (handles both wrapper <button> containing hidden <input type=file> AND custom drag-drop zones!)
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
  ): Promise<{
    url: string;
    mutationSeq: number;
    targetMutationSeq?: number;
    focusedBpId?: number;
    targetBpId?: number;
    targetVal?: string;
  }> {
    const binding = ref ? this.perception.getBinding(ref) : undefined;
    const evalRes = await pageSession
      .send<{ result?: { value?: { url: string; mutationSeq: number; focusedBpId?: number } } }>(
        'Runtime.evaluate',
        {
          expression: `({ url: location.href, mutationSeq: window.__bp ? window.__bp.mutationSeq : 0, focusedBpId: window.__bp?.getActiveFocusBpId?.() })`,
          returnByValue: true,
        }
      )
      .catch(() => ({ result: { value: { url: '', mutationSeq: 0, focusedBpId: undefined } } }));

    let targetMutationSeq: number | undefined;
    if (binding) {
      const targetSession = this.resolveTargetSession(pageSession, binding);
      if (targetSession !== pageSession || binding.contextId !== undefined) {
        await this.perception.ensureInPageRuntime(targetSession, binding.contextId).catch(() => {});
        const oopRes = await targetSession
          .send<{ result?: { value?: number } }>('Runtime.evaluate', {
            expression: 'window.__bp ? window.__bp.mutationSeq : 0',
            returnByValue: true,
            ...(binding.contextId !== undefined ? { contextId: binding.contextId } : {}),
          })
          .catch(() => null);
        targetMutationSeq = oopRes?.result?.value ?? 0;
      }
    }

    return {
      url: evalRes.result?.value?.url ?? '',
      mutationSeq: evalRes.result?.value?.mutationSeq ?? 0,
      targetMutationSeq,
      focusedBpId: evalRes.result?.value?.focusedBpId,
      targetBpId: binding?.bpId,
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
    targetSession: CdpSession,
    targetContextId: number | undefined,
    baseline: {
      url: string;
      mutationSeq: number;
      targetMutationSeq?: number;
      focusedBpId?: number;
      targetBpId?: number;
      targetVal?: string;
    },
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
      .send<{ result?: { value?: { url: string; mutationSeq: number; focusedBpId?: number } } }>('Runtime.evaluate', {
        expression: `({ url: location.href, mutationSeq: window.__bp ? window.__bp.mutationSeq : 0, focusedBpId: window.__bp?.getActiveFocusBpId?.() })`,
        returnByValue: true,
      })
      .catch(() => ({
        result: { value: { url: baseline.url, mutationSeq: baseline.mutationSeq, focusedBpId: baseline.focusedBpId } },
      }));

    const postUrl = postEval.result?.value?.url ?? baseline.url;
    const postSeq = postEval.result?.value?.mutationSeq ?? baseline.mutationSeq;
    const postFocus = postEval.result?.value?.focusedBpId;

    let oopMutated = false;
    if ((targetSession !== pageSession || targetContextId !== undefined) && baseline.targetMutationSeq !== undefined) {
      const oopPost = await targetSession
        .send<{ result?: { value?: number } }>('Runtime.evaluate', {
          expression: 'window.__bp ? window.__bp.mutationSeq : 0',
          returnByValue: true,
          ...(targetContextId !== undefined ? { contextId: targetContextId } : {}),
        })
        .catch(() => null);
      if ((oopPost?.result?.value ?? baseline.targetMutationSeq) > baseline.targetMutationSeq) {
        oopMutated = true;
      }
    }

    if (postUrl !== baseline.url) signals.push('url_changed');
    if (postSeq > baseline.mutationSeq || oopMutated) signals.push('dom_mutated');
    if (valueMutatedDirectly) signals.push('value_changed');
    if (scrolledDuringAct) signals.push('scroll_changed');

    // Meaningful focus_changed detection:
    // - Always counts for keyboard navigation (press)
    // - For clicks, counts if focus moved to an input/editable control OR programmatically shifted
    //   away from the clicked button itself (preserving strict NO_EFFECT detection on dead buttons!)
    if (postFocus !== undefined && postFocus !== baseline.focusedBpId) {
      if (cmd.op === 'press') {
        signals.push('focus_changed');
      } else {
        const clickedBinding = cmd.ref ? this.perception.getBinding(cmd.ref) : undefined;
        const isInputLikeTarget =
          clickedBinding !== undefined &&
          (clickedBinding.node.tag === 'input' ||
            clickedBinding.node.tag === 'textarea' ||
            clickedBinding.node.tag === 'select' ||
            clickedBinding.node.role === 'textbox' ||
            clickedBinding.node.role === 'searchbox' ||
            clickedBinding.node.role === 'combobox' ||
            Boolean(clickedBinding.node.states.editable));
        if (isInputLikeTarget || (baseline.targetBpId !== undefined && postFocus !== baseline.targetBpId)) {
          signals.push('focus_changed');
        }
      }
    }

    const delta = this.telemetry.collectDelta(cp);
    if (delta.causalRequests > 0) signals.push('network_triggered');
    if (delta.consoleAnomalies.some((c) => c.level === 'dialog')) signals.push('dialog_handled');
    if (delta.downloads.length > 0) signals.push('download_started');

    return signals;
  }

  private formatReceipt(r: Omit<ActionReceipt, 'formatted'>): string {
    const isPassword =
      r.resolvedTarget?.inputType === 'password' &&
      (r.action.op === 'fill' || r.action.op === 'type');
    const safeDisplayVal =
      r.action.value !== undefined
        ? isPassword
          ? '********'
          : r.action.value.slice(0, 60)
        : undefined;
    const cmdStr = `${r.action.op}${r.action.ref ? ' ' + r.action.ref : ''}${
      safeDisplayVal !== undefined ? ` "${safeDisplayVal}"` : ''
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
