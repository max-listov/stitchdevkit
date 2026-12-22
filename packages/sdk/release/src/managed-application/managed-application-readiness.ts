import path from 'node:path';
import type { ReleaseProbe, ReleaseProbeContext } from '../contract/adapters.ts';
import {
  addressBootProbe,
  type DeclaredBootProbe,
  isRoleHttpBootProbe,
} from '../contract/boot-probe.ts';
import type { ManagedApplicationRuntimePassport } from '../contract/managed-application-runtime.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import type { ResolvedApplicationRole } from './application-role.ts';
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

const HTTP_READINESS_POLL_INTERVAL_MS = 100;
const HTTP_READINESS_LIVENESS_INTERVAL_MS = 500;

function readDottedField(payload: unknown, fieldPath: string): unknown {
  let current: unknown = payload;
  for (const segment of fieldPath.split('.')) {
    if (typeof current !== 'object' || current === null || !(segment in current)) {
      return undefined;
    }
    current = Reflect.get(current, segment);
  }
  return current;
}

export interface HttpReadinessProbeContext {
  readonly project?: ReleaseProbeContext['project'] | undefined;
  readonly sha: string;
  readonly releaseRoot: string;
  readonly stateRoot: string;
  readonly processBindings: Readonly<
    Record<
      string,
      { readonly releaseEnvironment?: Readonly<Record<string, string>> | undefined }
    >
  >;
}

async function checkRoleProcessDead(
  context: HttpReadinessProbeContext,
  processName: string,
): Promise<string | null> {
  const project = context.project;
  if (!project) return null;
  const supervisor = project.processSupervisor;
  if (!supervisor || typeof supervisor.inspect !== 'function') return null;
  try {
    const snapshots = await supervisor.inspect({
      project,
      sha: context.sha,
      releaseRoot: context.releaseRoot,
      currentLink: path.join(releaseRuntimeRoot(project), 'current'),
      stateRoot: context.stateRoot,
    });
    const snapshot = snapshots[processName];
    if (snapshot === undefined) return 'missing';
    return snapshot.status === 'online' ? null : snapshot.status;
  } catch {
    // tolerates: a transient supervisor inspect failure must not hide the readiness probe loop.
    return null;
  }
}

/**
 * HTTP readiness probe for a managed application role.
 *
 * A `Type=simple` unit can be active in systemd before the application opens its
 * listening socket or finishes warming up, so a single `fetch` fails immediately
 * with `ECONNREFUSED`. Poll until `timeoutMs` while retrying connection failures
 * and `5xx` responses, fail fast if the supervised role process exits, and report
 * the actual elapsed duration on failure.
 */
export function managedApplicationHttpReadinessProbe(input: {
  probe: Extract<DeclaredBootProbe, { kind: 'http' }>;
  role: Pick<ResolvedApplicationRole, 'processName' | 'portEnvironmentName'>;
  pollIntervalMs?: number | undefined;
  livenessIntervalMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  sleep?: ((milliseconds: number) => Promise<void>) | undefined;
  fetchImpl?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
  inspectProcessStatus?:
    | ((
        context: HttpReadinessProbeContext,
        processName: string,
      ) => Promise<string | null>)
    | undefined;
}): {
  verify(context: HttpReadinessProbeContext): Promise<undefined>;
} {
  const timeoutMs = input.probe.timeoutMs;
  const expectedJson = isRoleHttpBootProbe(input.probe) ? input.probe.json : undefined;
  const pollIntervalMs = input.pollIntervalMs ?? HTTP_READINESS_POLL_INTERVAL_MS;
  const livenessIntervalMs =
    input.livenessIntervalMs ?? HTTP_READINESS_LIVENESS_INTERVAL_MS;
  const nowMs = input.nowMs ?? (() => Date.now());
  const sleep =
    input.sleep ??
    (async (milliseconds: number) => {
      await Bun.sleep(milliseconds);
    });
  const fetchImpl = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const inspectProcessStatus = input.inspectProcessStatus ?? checkRoleProcessDead;

  return {
    async verify(context: HttpReadinessProbeContext): Promise<undefined> {
      const variable = input.role.portEnvironmentName;
      const addressed = addressBootProbe(input.probe, {
        process: input.role.processName,
        variable,
        port:
          variable === null
            ? undefined
            : context.processBindings[input.role.processName]?.releaseEnvironment?.[
                variable
              ],
      });
      if (addressed.kind !== 'http') return undefined;
      const url = addressed.url;
      const startedAt = nowMs();
      const deadline = startedAt + timeoutMs;
      let lastLivenessCheckAt = startedAt;
      let lastFailure = 'no response';

      while (true) {
        const remaining = deadline - nowMs();
        const attemptBudget = Math.max(1, remaining);
        let response: Response | null = null;
        try {
          response = await fetchImpl(url, {
            ...(addressed.headers !== undefined ? { headers: addressed.headers } : {}),
            signal: AbortSignal.timeout(attemptBudget),
          });
        } catch (error: unknown) {
          lastFailure = error instanceof Error ? error.message : String(error);
        }

        if (response !== null) {
          if (response.ok) {
            if (expectedJson !== undefined) {
              let payload: unknown;
              try {
                payload = await response.json();
              } catch (error: unknown) {
                const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
                throw new Error(
                  `managed application readiness: ${url} returned non-JSON body after ${elapsedMs}ms: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
              for (const [fieldPath, expected] of Object.entries(expectedJson)) {
                const actual = readDottedField(payload, fieldPath);
                if (actual !== expected) {
                  const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
                  throw new Error(
                    `managed application readiness: ${url} expected ${fieldPath}=${JSON.stringify(expected)}, got ${JSON.stringify(actual)} after ${elapsedMs}ms`,
                  );
                }
              }
            }
            return undefined;
          }
          if (response.status >= 500 && response.status <= 599) {
            lastFailure = `answered ${response.status}`;
            try {
              await response.body?.cancel();
            } catch {
              // tolerates: cancelling a discarded 5xx readiness body cannot affect retry outcome.
            }
          } else {
            const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
            throw new Error(
              `managed application readiness: ${url} answered ${response.status} after ${elapsedMs}ms`,
            );
          }
        }

        const now = nowMs();
        if (now - lastLivenessCheckAt >= livenessIntervalMs || now >= deadline) {
          lastLivenessCheckAt = now;
          const deadStatus = await inspectProcessStatus(context, input.role.processName);
          if (deadStatus !== null) {
            const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
            throw new Error(
              `managed application readiness: process ${input.role.processName} is not running (${deadStatus}) after ${elapsedMs}ms while waiting for ${url} (last failure: ${lastFailure})`,
            );
          }
        }

        const pause = Math.min(pollIntervalMs, deadline - nowMs());
        if (pause <= 0) break;
        await sleep(pause);
      }

      const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
      throw new Error(
        `managed application readiness: ${url} did not answer after ${elapsedMs}ms (timeout ${timeoutMs}ms): ${lastFailure}`,
      );
    },
  };
}
