import type { CdpMultiplexer, CdpSession } from '../cdp/multiplexer.js';
import type { PerceptionEngine } from '../perception/fusion.js';
import type { ActionCommand, ActionReceipt, BatchReceipt } from '../protocol/ipc.js';
import type { ActionActuator } from './actuator.js';

/**
 * Guarded Micro-Batch Executor:
 * Executes deterministic action sequences in a single LLM turn at sub-100ms native speed,
 * while enforcing 3 strict hardware-style Circuit-Breaker Invariants before every step:
 *  1. Previous step succeeded cleanly (status === 'OK', zero NO_EFFECT, zero API/Soft/Console errors)
 *  2. No unexpected modal dialog hijacked focus outside the target scope
 *  3. Next step's target ref (or mid-batch semantic `target` query) exists, is enabled, and is unoccluded
 */
export class GuardedBatchRunner {
  constructor(
    private readonly mux: CdpMultiplexer,
    private readonly perception: PerceptionEngine,
    private readonly actuator: ActionActuator
  ) {}

  async runBatch(pageSession: CdpSession, steps: ActionCommand[]): Promise<BatchReceipt> {
    const startTs = performance.now();
    const stepReceipts: ActionReceipt[] = [];
    let circuitBrokenAt: BatchReceipt['circuitBrokenAt'];

    // Ensure fresh baseline snapshot if none exists yet
    if (this.perception.getLastNodes().length === 0) {
      await this.perception.captureSnapshot(this.mux, pageSession);
    }
    let baselineModalRef = this.perception
      .getLastNodes()
      .find((n) => n.role === 'dialog' || n.role === 'alertdialog')?.ref;

    for (let i = 0; i < steps.length; i++) {
      let step = steps[i];

      if (i > 0) {
        const prev = stepReceipts[i - 1];

        // Invariant 1: Previous step must be clean OK
        if (prev.status !== 'OK') {
          circuitBrokenAt = {
            stepIndex: i,
            reason: `Previous step #${i} (${prev.action.op}) returned status ${prev.status}${
              prev.causal.diagnostic ? `: ${prev.causal.diagnostic}` : ''
            }`,
          };
          break;
        }

        // Resolve optional semantic target query dynamically against post-step DOM (e.g. confirm button inside newly opened modal!)
        if (!step.ref && step.target) {
          const matched = this.perception.resolveSemanticTarget(step.target);
          if (matched) {
            step = { ...step, ref: matched.ref };
          } else {
            circuitBrokenAt = {
              stepIndex: i,
              reason: `Semantic target ${JSON.stringify(step.target)} for step #${i + 1} (${step.op}) not found in updated DOM state`,
            };
            break;
          }
        }

        // Invariant 2: Unexpected modal interruption guard
        const currentModalRef = prev.snapshot.activeModalRef;
        if (currentModalRef && currentModalRef !== baselineModalRef && step.ref) {
          const targetBinding = this.perception.getBinding(step.ref);
          if (!targetBinding || targetBinding.node.occluded) {
            circuitBrokenAt = {
              stepIndex: i,
              reason: `New modal (${currentModalRef}) appeared after step #${i}, occluding or superseding target ${step.ref}`,
            };
            break;
          }
        }
        baselineModalRef = currentModalRef;

        // Invariant 3: Target ref health pre-check (with automatic Semantic Ref Self-Healing on React remount!)
        if (step.ref) {
          let binding = this.perception.getBinding(step.ref);
          if (!binding) {
            binding = await this.perception.tryHealDetachedRef(this.mux, pageSession, step.ref);
          }
          if (!binding) {
            circuitBrokenAt = {
              stepIndex: i,
              reason: `Target ref ${step.ref} for step #${i + 1} (${step.op}) does not exist in updated DOM state`,
            };
            break;
          }
          if (binding.node.occluded) {
            circuitBrokenAt = {
              stepIndex: i,
              reason: `Target ref ${step.ref} for step #${i + 1} (${step.op}) is occluded by ${
                binding.node.occludedBy ?? 'overlay'
              }`,
            };
            break;
          }
          if (binding.node.states.disabled && step.op !== 'hover' && !(step.readyTimeoutMs && step.readyTimeoutMs > 0)) {
            circuitBrokenAt = {
              stepIndex: i,
              reason: `Target ref ${step.ref} for step #${i + 1} (${step.op}) is disabled`,
            };
            break;
          }
        }
        // Natural inter-field human eye-scan pause when running in humanized headed mode
        const interStepMs = this.actuator.getBatchInterStepDelayMs();
        if (interStepMs > 0) {
          await new Promise((r) => setTimeout(r, interStepMs));
        }
      }

      try {
        const isIntermediateStep = i < steps.length - 1;
        const receipt = await this.actuator.execute(pageSession, step, {
          lightweightSnapshot: isIntermediateStep,
        });
        stepReceipts.push(receipt);
      } catch (err) {
        circuitBrokenAt = {
          stepIndex: i,
          reason: err instanceof Error ? err.message : String(err),
        };
        break;
      }
    }

    const finalSnapshot =
      stepReceipts.length > 0 && !circuitBrokenAt
        ? stepReceipts[stepReceipts.length - 1].snapshot
        : await this.perception.captureSnapshot(this.mux, pageSession);

    const lastReceipt = stepReceipts[stepReceipts.length - 1];
    const allOk = !circuitBrokenAt && (!lastReceipt || lastReceipt.status === 'OK');
    const durationMs = Math.round((performance.now() - startTs) * 10) / 10;

    const lines: string[] = [];
    lines.push(
      `[Batch] ${allOk ? 'COMPLETED' : 'CIRCUIT_BROKEN'} | steps=${stepReceipts.length}/${steps.length} | total=${durationMs}ms`
    );
    if (circuitBrokenAt) {
      lines.push(`  ! Tripped before/at step #${circuitBrokenAt.stepIndex + 1}: ${circuitBrokenAt.reason}`);
    }
    for (let idx = 0; idx < stepReceipts.length; idx++) {
      const sr = stepReceipts[idx];
      lines.push(
        `  #${idx + 1} ${sr.status}: ${sr.action.op}${sr.action.ref ? ' ' + sr.action.ref : ''} (${sr.durationMs}ms, api=${sr.telemetry.causalRequests})`
      );
    }
    lines.push(finalSnapshot.formatted);

    return {
      ok: allOk,
      completedSteps: stepReceipts.length,
      totalSteps: steps.length,
      durationMs,
      circuitBrokenAt,
      stepReceipts,
      finalSnapshot,
      formatted: lines.join('\n'),
    };
  }
}
