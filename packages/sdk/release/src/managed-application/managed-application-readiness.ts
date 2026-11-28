import type { ReleaseProbe, ReleaseProbeContext } from '../contract/adapters.ts';
import type { ManagedApplicationRuntimePassport } from '../contract/managed-application-runtime.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  createManagedApplicationRuntimePassport,
  readManagedApplicationRuntimeProjection,
} from './managed-application-runtime-preset.ts';

/**
 * One evaluator, three callers.
 *
 * Activation, restart and reconcile were answering the same question by
 * different means and nothing kept the answers together — activation asked a
 * probe the consumer wrote, while the other two read the application's own
 * state. A verdict that depends on which path asked is not a verdict.
 *
 * Keeping it in its own module is the mechanism, not the tidiness: a function
 * living inside one caller is a function the other callers can only copy.
 */
type ApplicationReadinessOutcome =
  | 'ready'
  | 'not-yet'
  | 'state-unreadable'
  | 'state-stale'
  | 'state-identity-mismatch'
  | 'state-unhealthy';

interface ApplicationReadinessInput {
  runtimeRoot: string;
  passport: ManagedApplicationRuntimePassport;
  /** Published before this instant proves nothing about the process we just started. */
  notBefore?: string | null;
  /** How old an already-running unit's state may be and still mean anything. */
  maxStateAgeMs?: number | undefined;
  nowMs?: () => number;
}

export async function evaluateApplicationReadiness(
  input: ApplicationReadinessInput,
): Promise<ApplicationReadinessOutcome> {
  const projection = await readManagedApplicationRuntimeProjection({
    runtimeRoot: input.runtimeRoot,
    passport: input.passport,
  });
  if (projection.state.status !== 'observed') {
    /*
     * Damaged, oversized or identity-drifted evidence is not the same fact as
     * "not ready yet", and collapsing them told an operator the wait ran out
     * when the truth was that the evidence could not be read at all.
     */
    const reason = projection.state.reason;
    if (reason === 'identity-mismatch') return 'state-identity-mismatch';
    if (reason === 'invalid' || reason === 'oversized') return 'state-unreadable';
    /* not-declared, missing and unavailable are "not yet", not "broken". */
    return 'not-yet';
  }
  const state = projection.state.value;
  const notBefore = input.notBefore ?? null;
  if (notBefore !== null && state.reportedAt < notBefore) return 'not-yet';
  if (input.maxStateAgeMs !== undefined) {
    const now = (input.nowMs ?? (() => Date.now()))();
    if (now - new Date(state.reportedAt).getTime() > input.maxStateAgeMs) {
      return 'state-stale';
    }
  }
  if (state.schema === 'managed-application-runtime-server-state/v1') {
    return state.readiness === 'ready' ? 'ready' : 'not-yet';
  }
  if (state.snapshot.health === 'unhealthy') return 'state-unhealthy';
  return state.snapshot.ready ? 'ready' : 'not-yet';
}

/** A terminal outcome is one that waiting longer cannot change. */
export function isTerminalReadinessOutcome(
  outcome: ApplicationReadinessOutcome,
): boolean {
  return outcome !== 'ready' && outcome !== 'not-yet';
}

/**
 * The activation-side caller of the same evaluator.
 *
 * Activation used to ask a probe the consumer wrote while restart and reconcile
 * read the application's own state, so a verdict depended on which path asked —
 * which is not a verdict. A managed application no longer has to write one: it
 * declares that its readiness *is* its published state, and all three paths then
 * compute the answer with one function.
 */
export function managedApplicationStateProbe(input: {
  runtimeRoot: string;
  passport: ManagedApplicationRuntimePassport;
  timeoutMs?: number;
  pollIntervalMs?: number;
  notBefore?: () => string | null;
  nowMs?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Omit<ReleaseProbe, 'id' | 'phase' | 'process' | 'verify'> & {
  /* It reads the application's own state, so it needs nothing from the context. */
  verify(): Promise<void>;
} {
  return {
    async verify() {
      const nowMs = input.nowMs ?? (() => Date.now());
      const sleep =
        input.sleep ??
        (async (milliseconds: number) => {
          await Bun.sleep(milliseconds);
        });
      const deadline = nowMs() + (input.timeoutMs ?? 30_000);
      let last: ApplicationReadinessOutcome = 'not-yet';
      do {
        last = await evaluateApplicationReadiness({
          runtimeRoot: input.runtimeRoot,
          passport: input.passport,
          notBefore: input.notBefore?.() ?? null,
          nowMs,
        });
        if (last === 'ready') return;
        /* Waiting longer cannot change a damaged file or a foreign identity. */
        if (isTerminalReadinessOutcome(last)) break;
        const pause = Math.min(input.pollIntervalMs ?? 100, deadline - nowMs());
        if (pause > 0) await sleep(pause);
      } while (nowMs() < deadline);
      throw new Error(
        `managed-application-not-ready: ${last === 'not-yet' ? 'readiness-timeout' : last}`,
      );
    },
  };
}

/**
 * The same evaluator, reached from a probe that resolves its own binding.
 *
 * `managedApplicationStateProbe` needs a runtime root and a passport, and both
 * belong to the release rather than to the declaration — so the derivation that
 * builds probes at definition time could not produce one, and returned nothing
 * for a role whose readiness is its published state. The comment beside it said
 * a caller that wanted the state form would pass `readiness` explicitly; on the
 * canonical path there is no such caller, and never was. The option was written
 * for somebody who does not exist, and the effect was that a role without an
 * HTTP listener went through activation, restart and reconcile without the one
 * evaluator all three are supposed to share.
 *
 * Nothing was missing except the timing. A probe is verified with a context
 * carrying the project — including the runtime root the node issued — and the
 * revision, which is everything the passport is made of. Resolving at verify
 * time rather than at definition time closes it with no new declaration.
 */
export function managedApplicationStateReleaseProbe(input: {
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
  notBefore?: (() => string | null) | undefined;
  nowMs?: (() => number) | undefined;
  sleep?: ((milliseconds: number) => Promise<void>) | undefined;
}): Pick<ReleaseProbe, 'verify'> {
  return {
    async verify(context: ReleaseProbeContext): Promise<undefined> {
      const declaration = context.project.managedApplicationRuntime;
      if (!declaration) {
        throw new Error(
          'managed-application-readiness-undeclared: a role whose readiness is its published state needs a managed application runtime declaration to publish it under',
        );
      }
      const identity = resolveReleaseObservationIdentity(context.project);
      if (!identity) {
        throw new Error(
          'managed-application-readiness-unidentified: published state is filed by deployment, so the project must declare one',
        );
      }
      await managedApplicationStateProbe({
        runtimeRoot: releaseRuntimeRoot(context.project),
        passport: createManagedApplicationRuntimePassport({
          identity,
          releaseSha: context.sha,
          declaration,
        }),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.pollIntervalMs !== undefined
          ? { pollIntervalMs: input.pollIntervalMs }
          : {}),
        ...(input.notBefore ? { notBefore: input.notBefore } : {}),
        ...(input.nowMs ? { nowMs: input.nowMs } : {}),
        ...(input.sleep ? { sleep: input.sleep } : {}),
      }).verify();
      return undefined;
    },
  };
}
