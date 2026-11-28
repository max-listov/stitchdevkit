import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { observeProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { NODE_RUN_ENVIRONMENT } from '../../../src/node-run-environment.ts';
import type { StageOperatorInput } from '../engine/command.ts';
import { ReleaseCancellationError } from '../engine/control.ts';
import { recordEngineEvidence } from '../engine/stage-log.ts';
import { BuildWaitReasonSchema } from './build-admission-contract.ts';
import { BuildAdmissionProgress } from './build-admission-progress.ts';
import { buildExecution, localBuildResourceCheck } from './build-resource-context.ts';
import { buildResourceEnforcementRefusal } from './build-resource-enforcement.ts';
import { BUILD_RESOURCE_GUARD } from './build-resource-guard.ts';
import { prepareBuildHost, stopBuildScope } from './build-resource-host.ts';
import { resolveBuildResourceLimits } from './build-resource-limits.ts';
import { buildAdmissionFloorMb, buildOvercommitMb } from './build-resource-policy.ts';
import { describeBoundedBuild, describeBuildOutcome } from './build-resource-said.ts';

/** How much of a command line a receipt line carries before it is cut. */
const COMMAND_LABEL_MAX = 120;

/**
 * How long a build waits for the serving reserve while nothing gives memory back.
 *
 * The admission floor adds back what running builds hold, so a node short of
 * its serving reserve is short because of memory no build owns, and the whole
 * queue window used to be spent waiting on it anyway: fifteen refusals on one
 * production node in three weeks, each after fifteen minutes, several with no
 * other build on the machine. The wait now lasts while free memory keeps
 * climbing toward the floor and ends a minute after it stops. A slot held by
 * another build is still waited for the whole window, because that one ends.
 */
const HEADROOM_STALL_SECONDS = 60;

/**
 * Whose number this is, in a form a receipt can carry.
 *
 * The peak was reported without it, so a receipt said 5322 MiB and could not
 * say what spent it — the first question anyone asks after a refusal, and one
 * the artifact could not answer at all. A consumer comparing the extremes of
 * three releases could not even tell whether they belonged to the same command.
 *
 * Bounded and sanitised because it is interpolated into JSON by the guard: a
 * quote or a backslash arriving from an argument would produce a receipt line
 * that no longer parses, which trades a missing address for a lost record.
 * Characters outside the set become `.`, so the result is always shorter or the
 * same length and never changes where the fields are.
 */
export function buildCommandLabel(input: {
  command: string;
  args: readonly string[];
}): string {
  const line = [input.command, ...input.args].join(' ');
  const safe = line.replaceAll(/[^A-Za-z0-9 ._/@:=+-]/g, '.');
  return safe.length <= COMMAND_LABEL_MAX
    ? safe
    : `${safe.slice(0, COMMAND_LABEL_MAX - 1)}…`;
}

export interface GuardedBuildCommand {
  label: string;
  className: string;
  admission: BuildAdmissionProgress;
  finishAdmission(): Promise<BuildAdmissionRefusedError | null>;
  settle(): Promise<void>;
}

export async function runBuildResourceCommand(
  input: StageOperatorInput,
  execute: (input: StageOperatorInput, guard?: GuardedBuildCommand) => Promise<void>,
): Promise<void> {
  const context = buildExecution.getStore();
  const local = localBuildResourceCheck.getStore();
  /* Only a node's guard queues a build; anywhere else the next build of the wave starts at once. */
  if (!context?.policy || input.pathPolicy === 'bounded-system')
    input.admission?.admitted();
  if (!context && local) return local.run(input, execute);
  if (!context || input.pathPolicy === 'bounded-system') {
    if (input.buildResourceLimits !== undefined)
      throw new Error('build-resource-limits-requires-enforcement-context');
    return execute(input);
  }
  const refusal = buildResourceEnforcementRefusal({
    platform: context.platform ?? process.platform,
    nodePolicy: context.policy !== null,
    limits: input.buildResourceLimits !== undefined,
    resourceClass: Boolean(input.buildResourceClass),
  });
  if (refusal) throw new Error(refusal);
  const policy = context.policy;
  if (!policy) return execute(input);
  await input.admission?.after;
  await context.assertNotCancelled();
  const { className, resource } = resolveBuildResourceLimits(
    policy,
    input.buildResourceClass,
    input.buildResourceLimits,
  );
  const startedAt = Date.now();
  const host = await prepareBuildHost(context.stateRoot, policy);
  // The guard compares this start tick with `/proc/<pid>/stat` of the owner while it waits.
  const owner = await observeProcessInstance(process.pid);
  if (owner.state !== 'observed')
    throw new Error('build-resource-owner-identity-unavailable', { cause: owner.cause });
  const birth = owner.instance.startId;
  const unit = `devkit-build-${randomUUID()}.scope`;
  const refusalFile = path.join(host.locks, `${unit}.refusal.json`);
  const outcomeFile = path.join(host.locks, `${unit}.outcome.json`);
  /* The guard writes it when the build takes its slot or starts to wait; the next build of the wave then asks. */
  const turnFile = path.join(host.locks, `${unit}.turn`);
  const admission = new BuildAdmissionProgress(turnFile, () =>
    input.admission?.admitted(),
  );
  const bounded = {
    buildResources: 'bounded',
    unit,
    class: className,
    commandLabel: buildCommandLabel(input),
    memoryMb: resource.memoryMb,
    admitRequiresMb: buildAdmissionFloorMb(policy, resource),
    overcommitMb: buildOvercommitMb(policy),
    cpuPercent: resource.cpuPercent,
    tasksMax: resource.tasksMax,
    queueSeconds: policy.waitSeconds,
  };
  recordEngineEvidence(JSON.stringify(bounded), describeBoundedBuild(bounded));
  const done = new AbortController();
  let controlFailure: unknown;
  let confirmedCancellation = false;
  let admissionReadFailed = false;
  const failures: unknown[] = [];
  const monitor = (async () => {
    while (!done.signal.aborted) {
      if (!admissionReadFailed && !admission.admitted) {
        try {
          await admission.read();
        } catch (error) {
          admissionReadFailed = true;
          failures.push(error);
        }
      }
      try {
        await context.assertNotCancelled();
      } catch (error) {
        controlFailure = error;
        if (error instanceof ReleaseCancellationError) confirmedCancellation = true;
        // Repeat until the launcher exits: cancellation may precede scope creation.
        try {
          await stopBuildScope(unit);
        } catch (stopError) {
          controlFailure = new AggregateError(
            [error, stopError],
            'Build cancellation failed',
          );
        }
      }
      if (done.signal.aborted) break;
      try {
        await delay(100, undefined, { signal: done.signal });
      } catch (cause) {
        if (!done.signal.aborted) throw cause;
      }
    }
  })();
  let finalAdmission: Promise<BuildAdmissionRefusedError | null> | undefined;
  const finishAdmission = () =>
    (finalAdmission ??= (async () => {
      done.abort();
      await monitor;
      await admission.read();
      const refusal = await namedAdmissionRefusal(refusalFile);
      if (refusal) admission.refused(refusal.constraint, refusal.waitMs);
      else if (input.signal?.aborted || context.signal?.aborted || confirmedCancellation)
        admission.cancelled();
      return refusal;
    })());
  let scopeStopped = false;
  const settle = async () => {
    if (scopeStopped) return;
    await stopBuildScope(unit);
    scopeStopped = true;
  };
  try {
    await execute(
      {
        ...input,
        /*
         * A Go runtime (the TypeScript 7 compiler among them) does not read the scope's memory
         * limit and lets its heap grow until the kernel kills it. A soft limit under the scope's
         * makes it collect first; a value the project set itself is kept.
         */
        env: {
          GOMEMLIMIT: `${Math.floor(resource.memoryMb * 0.9)}MiB`,
          ...input.env,
          /*
           * The scope is this command's admitted run: a `devkit-run` inside it takes no
           * second place and asks no second headroom, so the command declares its own peak.
           */
          [NODE_RUN_ENVIRONMENT]: JSON.stringify({
            unit,
            manager: 'system',
            scratchBytes: null,
            cpuPercent: resource.cpuPercent,
          }),
        },
        command: '/usr/bin/systemd-run',
        args: [
          '--system',
          '--scope',
          '--quiet',
          '--collect',
          '--expand-environment=no',
          `--unit=${unit}`,
          `--slice=${host.slice}`,
          `--property=MemoryMax=${resource.memoryMb}M`,
          '--property=MemorySwapMax=0',
          `--property=CPUQuota=${resource.cpuPercent}%`,
          ...(resource.allowedCpus
            ? [`--property=AllowedCPUs=${resource.allowedCpus}`]
            : []),
          `--property=TasksMax=${resource.tasksMax}`,
          `--property=RuntimeMaxSec=${policy.runSeconds + policy.waitSeconds}s`,
          '--property=TimeoutStopSec=2s',
          '--',
          '/bin/bash',
          // The fixed guard executes inside its build scope. SSH startup must not move it
          // to the operator's login scope or run their profile before this program.
          '--noprofile',
          '--norc',
          '-c',
          BUILD_RESOURCE_GUARD,
          'build-resource-guard',
          host.locks,
          String(resource.slots),
          String(policy.waitSeconds),
          String(process.pid),
          birth,
          unit,
          className,
          String(buildAdmissionFloorMb(policy, resource) * 1024 * 1024),
          path.join('/sys/fs/cgroup', host.slice),
          refusalFile,
          String(resource.memoryMb),
          outcomeFile,
          turnFile,
          buildCommandLabel(input),
          String(Math.min(policy.waitSeconds, HEADROOM_STALL_SECONDS)),
          input.command,
          ...(input.disableBunAutoInstall && /(^|\/)bun$/.test(input.command)
            ? ['--no-install']
            : []),
          ...input.args,
        ],
        disableBunAutoInstall: false,
      },
      {
        label: [input.command, ...input.args].join(' '),
        className,
        admission,
        finishAdmission,
        settle,
      },
    );
  } catch (error) {
    const primary = runtimeBudgetRefusal({
      error,
      elapsedMs: Date.now() - startedAt,
      budgetSeconds: policy.runSeconds + policy.waitSeconds,
      className,
    });
    failures.push(primary);
    try {
      const refusal = await finishAdmission();
      if (refusal !== null) {
        refusal.cause = primary;
        failures.splice(failures.indexOf(primary), 1, refusal);
      }
    } catch (refusalError) {
      if (!failures.includes(refusalError)) failures.push(refusalError);
    }
  } finally {
    const cleanup = [
      finishAdmission,
      async () => {
        const outcome = await readFile(outcomeFile, 'utf8').catch((error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        });
        if (outcome !== null)
          recordEngineEvidence(outcome.trim(), describeBuildOutcome(outcome.trim()));
      },
      settle,
      async () => {
        await rm(refusalFile, { force: true });
      },
      async () => {
        await rm(outcomeFile, { force: true });
      },
      async () => {
        await rm(turnFile, { force: true });
      },
    ];
    for (const settle of cleanup) {
      try {
        await settle();
      } catch (error) {
        if (!failures.includes(error)) failures.push(error);
      }
    }
  }
  if (controlFailure) failures.unshift(controlFailure);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, failures.map(String).join('; '));
}

/**
 * A build that was never admitted, named as such.
 *
 * Without this the two outcomes are one exit status: a consumer reading
 * "command failed" goes looking for a defect in its own build when the cause
 * was the node's free memory, which is a search that cannot succeed. The
 * guard leaves its verdict on disk precisely so the failure can carry what was
 * required and what was there.
 */
export class BuildAdmissionRefusedError extends Error {
  readonly requiredMb: number;
  readonly availableMb: number;
  readonly constraint: z.infer<typeof BuildWaitReasonSchema>;
  readonly waitMs: number;

  constructor(verdict: z.infer<typeof BuildAdmissionVerdictSchema>) {
    /*
     * The numbers quoted are the ones that caused the refusal. A build held
     * out because every slot was busy is not short of memory, and reciting
     * memory at it sends the reader to measure the wrong thing.
     */
    super(
      verdict.constraint === 'serving-headroom'
        ? 'Build was not admitted: the node kept its serving reserve. ' +
            `${verdict.requiredMb} MiB had to be free, ${verdict.availableMb} MiB was` +
            (verdict.reason === 'headroom-stalled'
              ? `, and free memory stopped moving toward it for ${HEADROOM_STALL_SECONDS} s ` +
                `(${verdict.waitedSeconds ?? '?'} s waited). `
              : '. ') +
            'The build did not run and did not fail.'
        : 'Build was not admitted: the queue deadline expired before a slot of its class ' +
            'was granted. The build did not run and did not fail.',
    );
    this.name = 'BuildAdmissionRefusedError';
    this.requiredMb = verdict.requiredMb;
    this.availableMb = verdict.availableMb;
    this.constraint = verdict.constraint;
    this.waitMs = Math.round((verdict.waitedSeconds ?? 0) * 1000);
  }
}

/**
 * A build stopped by its runtime budget, said as that rather than as a failure.
 *
 * `RuntimeMaxSec` kills the scope and the guard dies before it can write
 * anything, so the parent saw an ordinary command failure and a reader went
 * looking for a defect in the build. The budget is wall clock, and wall clock
 * is the one quantity admission does not control: a class bounds the memory
 * and the CPU share of ONE command, while the stage around it runs its own
 * commands in parallel waves. Measured on a live node: twenty-four commands,
 * two hundred and sixty-four seconds of work, a stage that varied fourfold
 * between releases while the sequential preamble stayed flat.
 *
 * So the refusal says which budget ended it and that the number it measures is
 * shared. It does not pretend the build grew heavier.
 */
export function runtimeBudgetRefusal(input: {
  error: unknown;
  elapsedMs: number;
  budgetSeconds: number;
  className: string;
}): unknown {
  if (input.elapsedMs < input.budgetSeconds * 1000) return input.error;
  return new Error(
    `Build stopped by its runtime budget after ${(input.elapsedMs / 1000).toFixed(1)}s ` +
      `(class ${input.className}, budget ${input.budgetSeconds}s). That budget is wall ` +
      'clock, and wall clock is shared: admission bounds the memory and CPU share of this ' +
      'command, not the commands its own stage runs beside it.',
    { cause: input.error },
  );
}

/**
 * Exported so the refusal can be exercised rather than reasoned about.
 *
 * `BuildAdmissionRefusedError` existed in source and in no test: the branch is
 * reached only when a node runs out of headroom, which a consumer can produce
 * only by exhausting a production machine. So the one named failure a consumer
 * is most likely to meet was the one nobody had ever seen fire, and the check
 * it deserved could be written only where a bench with a low ceiling exists.
 */
export async function namedAdmissionRefusal(
  file: string,
): Promise<BuildAdmissionRefusedError | null> {
  const contents = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (contents === null) return null;
  const verdict = BuildAdmissionVerdictSchema.parse(JSON.parse(contents));
  return new BuildAdmissionRefusedError(verdict);
}

const BuildAdmissionVerdictSchema = z.object({
  requiredMb: z.number().nonnegative(),
  availableMb: z.number().nonnegative(),
  constraint: BuildWaitReasonSchema,
  reason: z.string().optional(),
  waitedSeconds: z.number().nonnegative().optional(),
});
