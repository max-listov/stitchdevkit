import path from 'node:path';
import {
  attachFailedRoleLogs,
  buildFailedRoleLogTail,
  tailOfScan,
} from '../cli/failed-role-logs.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import {
  managedLogNamespace,
  managedUnitLogRelativePath,
} from '../supervisor/systemd-boot-binding.ts';
import { standbySystemdUnit } from '../supervisor/systemd-standby-names.ts';
import { TrafficSwitchRefusal } from '../traffic-switch/client.ts';
import type { SystemdUnitObservation } from './systemd-host-driver.ts';
import type { SystemdRuntime } from './systemd-runtime.ts';
import type { SwitchCanonicalService } from './systemd-switch-traffic.ts';

/** Which switch service and slot failed a health check during deploy or resume. */
export interface CandidateUnhealthyContext {
  readonly service: SwitchCanonicalService;
  readonly slot: 'canonical' | 'standby';
}

/** Optional hook that enriches a `candidate-unhealthy` refusal before rollback mutates the unit. */
export type OnCandidateUnhealthy = (
  error: unknown,
  context: CandidateUnhealthyContext,
) => Promise<unknown>;

function formatUnitSummary(unit: string, observation: SystemdUnitObservation): string {
  const parts = [`${observation.activeState}/${observation.subState}`];
  if (
    observation.loadState === 'loaded' &&
    observation.result !== undefined &&
    observation.result !== 'success'
  ) {
    parts.push(`result=${observation.result}`);
  }
  if (observation.exitCode !== undefined) {
    parts.push(
      observation.exitStatus !== undefined
        ? `exit=${observation.exitCode}/${observation.exitStatus}`
        : `exit=${observation.exitCode}`,
    );
  }
  parts.push(`restarts=${observation.restartCount}`);
  return `unit ${unit}: ${parts.join(', ')}`;
}

function inspectCommandFor(input: {
  readonly runtime: Pick<SystemdRuntime, 'processes'>;
  readonly process: ReleaseProcessContext;
  readonly processName: string;
  readonly unit: string;
}): string {
  const binding = input.runtime.processes[input.processName];
  if (binding?.boot?.logLifecycle) {
    return `journalctl --namespace=${managedLogNamespace(binding.unit)} -u ${input.unit} --no-pager -n 50`;
  }
  const releaseProcess = getReleaseProcesses(input.process.project).find(
    (entry) => entry.name === input.processName,
  );
  if (binding?.boot && releaseProcess) {
    return `tail -n 50 ${path.join(input.process.stateRoot, managedUnitLogRelativePath(releaseProcess))}`;
  }
  if (releaseProcess) {
    return `tail -n 50 ${path.join(input.process.stateRoot, releaseProcess.logs.error)} ${path.join(input.process.stateRoot, releaseProcess.logs.combined)}`;
  }
  return `journalctl -u ${input.unit} --no-pager -n 50`;
}

/**
 * Append secret-free systemd status and the exact log inspection command to a
 * `candidate-unhealthy` refusal before rollback stops or overwrites the failing unit.
 * Preserves `error.cause` (not `error` itself) so `describeFailure` does not duplicate
 * the message or exhaust its cause-depth budget.
 */
export async function enrichCandidateUnhealthyError(
  error: unknown,
  input: {
    readonly runtime: Pick<SystemdRuntime, 'processes' | 'driver'>;
    readonly process: ReleaseProcessContext;
    readonly processName: string;
    readonly slot: 'canonical' | 'standby';
    readonly unit?: string;
    readonly journalCursor?: string;
    readonly privateEnvironment?: PrivateRuntimeEnvironment;
  },
): Promise<unknown> {
  if (!(error instanceof TrafficSwitchRefusal) || error.code !== 'candidate-unhealthy') {
    return error;
  }
  const binding = input.runtime.processes[input.processName];
  if (!binding) return error;
  const unit =
    input.unit ??
    (input.slot === 'standby' ? standbySystemdUnit(binding.unit) : binding.unit);
  let summary = `unit ${unit}: observation unavailable`;
  try {
    const observation = await input.runtime.driver.observe(unit);
    summary = formatUnitSummary(unit, observation);
  } catch {
    // tolerates: unit observation failure during candidate-unhealthy diagnostics; report observation unavailable instead of masking the refusal.
  }
  const inspect = inspectCommandFor({
    runtime: input.runtime,
    process: input.process,
    processName: input.processName,
    unit,
  });
  const enriched = new TrafficSwitchRefusal({
    code: error.code,
    status: error.status,
    message: `${error.detail}; ${summary}; inspect: ${inspect}`,
    action: error.action,
    cause: error.cause,
  });
  if (
    input.journalCursor &&
    binding.boot?.logLifecycle &&
    input.runtime.driver.scanJournalSince
  ) {
    const { driver } = input.runtime;
    const cursor = input.journalCursor;
    const rawText = await tailOfScan(
      (visit) =>
        driver.scanJournalSince?.(
          unit,
          managedLogNamespace(binding.unit),
          cursor,
          visit,
        ) ?? Promise.resolve(),
    )
      // tolerates: diagnostic journal read failure must not hide the candidate-unhealthy refusal.
      .catch(() => '');
    const tail = buildFailedRoleLogTail({
      role: input.processName,
      source: 'journal',
      rawText,
      privateEnvironment: input.privateEnvironment,
      extraSecrets: Object.values(input.process.issuedDatabase ?? {}),
    });
    if (tail !== null) attachFailedRoleLogs(enriched, [tail]);
  }
  return enriched;
}
