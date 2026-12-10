import { commandText } from '../../../src/command.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import { type DevStandHostDriver, requireSystemctlZero } from './host-driver.ts';
import { waitForDevStandRoleReadiness } from './readiness.ts';
import {
  type DevStandDependencyCondition,
  dependencyCondition,
  dependencyRoleIds,
} from './role-dependencies.ts';
import { startDevStandRoleUnit } from './role-unit-start.ts';
import { devStandInstalledUnit } from './role-units.ts';

/** How many lines of a failed job's journal its refusal carries. */
const JOB_FAILURE_LOG_LINES = 20;

/** What starting the selected roles did, in the order a reader can follow. */
export interface DevStandRolesStarted {
  /** The installed units, by start level of the dependency graph (the old waves). */
  startedWaves: string[][];
  /** Roles that passed their readiness wait, in the order they passed it. */
  readyRoles: string[];
  /** Jobs that ran to their end with exit status 0. */
  completedJobs: string[];
  /** Units restarted because `apply` had just changed them. */
  restartedUnits: string[];
}

/** The journal lines of the unit's last run, for a refusal that says what the job printed. */
async function jobLogTail(unit: string, driver: DevStandHostDriver): Promise<string> {
  try {
    const outcome = await driver.runJournalctlCapture(
      ['-u', unit, '-n', String(JOB_FAILURE_LOG_LINES), '-o', 'cat'],
      { timeoutMs: 10_000 },
    );
    return commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  } catch (error) {
    // tolerates: a journal that cannot be read leaves the job's failure without its log, which the refusal says.
    return `(journal unreadable: ${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Run a job to its end: the oneshot's start returns when the process exits, and the unit stays
 * `active (exited)` only if it exited 0. Anything else refuses the stand coming up with systemd's
 * `Result` and the last lines the job wrote.
 */
async function runDevStandJob(
  standId: string,
  role: DevStandRole,
  driver: DevStandHostDriver,
  restart: boolean,
): Promise<void> {
  const unit = resolveDevStandRoleUnit(standId, role);
  let startFailure: unknown = null;
  try {
    if (restart) await restartUnit(unit, driver, role.job?.timeoutMs ?? 0);
    else await startDevStandRoleUnit(standId, role, driver);
  } catch (error) {
    // tolerates: the job's failed start is read back from systemd below and refused with its result and log.
    startFailure = error;
  }
  const state = (await driver.showUnits([unit])).get(unit);
  if (
    startFailure === null &&
    state?.activeState === 'active' &&
    state.subState === 'exited'
  )
    return;
  const result = state?.result ?? 'unknown';
  const log = await jobLogTail(unit, driver);
  throw new DevStandRunnerRefusal(
    'dev-stand-job-failed',
    `job "${role.id}" (${unit}) did not complete successfully: result ${result}, state ${state?.activeState ?? 'unknown'}/${state?.subState ?? 'unknown'}${log ? `\n${log}` : ''}`,
    ...(startFailure === null ? [] : [{ cause: startFailure }]),
  );
}

async function restartUnit(
  unit: string,
  driver: DevStandHostDriver,
  extraTimeoutMs: number,
): Promise<void> {
  requireSystemctlZero(
    await driver.runSystemctl(['restart', '--', unit], {
      timeoutMs: 60_000 + extraTimeoutMs,
    }),
    `systemctl restart ${unit}`,
  );
}

/** The levels of the start order among the selected roles, providers first. */
function startLevels(
  declaration: DevStandDeclaration,
  selected: ReadonlySet<string>,
): string[][] {
  return [
    ...processStopWaves(
      declaration.roles.map((role) => ({
        name: role.id,
        dependsOn: dependencyRoleIds(role),
      })),
      new Set(declaration.roles.map((role) => role.id)),
    ),
  ]
    .reverse()
    .map((wave) => wave.filter((roleId) => selected.has(roleId)))
    .filter((wave) => wave.length > 0);
}

/**
 * Start the selected roles of a stand by their dependency conditions: each role starts as soon as
 * every selected role it depends on has reached what it waits for — started, healthy, or (a job)
 * completed successfully — and not later, so a role waiting only for `started` does not wait for
 * its provider's readiness. A dependency on a role not selected is not waited on, as `up <role>`
 * starts only what it names. A unit in `restartUnits` (one `apply` has just changed) is restarted
 * instead of started; every other running unit is left as it runs.
 */
export async function startDevStandRoles(input: {
  declaration: DevStandDeclaration;
  selectedIds: readonly string[];
  driver: DevStandHostDriver;
  restartUnits?: ReadonlySet<string>;
}): Promise<DevStandRolesStarted> {
  const { declaration, driver } = input;
  const selected = new Set(input.selectedIds);
  const restartUnits = input.restartUnits ?? new Set<string>();
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const readyRoles: string[] = [];
  const completedJobs: string[] = [];
  const restartedUnits: string[] = [];
  const started = new Map<string, Promise<void>>();
  const healthy = new Map<string, Promise<void>>();

  const reached = (
    roleId: string,
    condition: DevStandDependencyCondition,
  ): Promise<void> => {
    bring(roleId);
    const promise = (condition === 'started' ? started : healthy).get(roleId);
    return promise ?? Promise.resolve();
  };

  function bring(roleId: string): void {
    if (started.has(roleId)) return;
    const role = roleById.get(roleId);
    if (role === undefined) return;
    const unit = resolveDevStandRoleUnit(declaration.id, role);
    const restart = restartUnits.has(unit);
    const dependencies = (role.dependsOn ?? []).filter((dependency) =>
      selected.has(dependency.role),
    );
    const begun = Promise.all(
      dependencies.map((dependency) => {
        const target = roleById.get(dependency.role);
        return target === undefined
          ? Promise.resolve()
          : reached(dependency.role, dependencyCondition(dependency, target));
      }),
    ).then(async () => {
      const restarting = restart && role.schedule === undefined;
      if (role.job !== undefined) {
        await runDevStandJob(declaration.id, role, driver, restarting);
        completedJobs.push(role.id);
      } else if (restarting) {
        await restartUnit(unit, driver, role.handshake?.timeoutMs ?? 0);
      } else {
        await startDevStandRoleUnit(declaration.id, role, driver);
      }
      if (restarting) restartedUnits.push(unit);
    });
    started.set(roleId, begun);
    healthy.set(
      roleId,
      begun.then(async () => {
        /* A job is healthy by ending well, a scheduled role by its timer being armed. */
        if (role.job !== undefined || role.schedule !== undefined) return;
        await waitForDevStandRoleReadiness(role, unit, driver);
        readyRoles.push(role.id);
      }),
    );
  }

  for (const roleId of input.selectedIds) bring(roleId);
  /* Every start is waited to its end, so no unit is still being started when the first failure is the answer. */
  const settled = await Promise.allSettled([...healthy.values()]);
  for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
  return {
    startedWaves: startLevels(declaration, selected).map((wave) =>
      wave.flatMap((roleId) => {
        const role = roleById.get(roleId);
        return role === undefined ? [] : [devStandInstalledUnit(declaration.id, role)];
      }),
    ),
    readyRoles,
    completedJobs,
    restartedUnits,
  };
}
