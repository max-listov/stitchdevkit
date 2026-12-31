import { randomUUID } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  type CommandOutput,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { measureLiveDirectoryBytes } from '../../../src/directory-bytes.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ManagedInstall } from '../build/managed-install-contract.ts';
import { machineOverload } from '../node/machine-overload.ts';
import {
  admissionWaitsOut,
  describeAdmissionLockBusy,
  type NodeRunWait,
  standInNodeLine,
} from '../node/run-line.ts';
import { deliveryLimitMs, readNodeRunPolicy } from '../node/run-policy.ts';
import { readNodeRunPriority } from '../node/run-priorities.ts';
import { NodeStateLockTimeoutError } from '../node/state-lock.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { admitRun, describeRunAdmission, type RunAdmissionOutcome } from './admission.ts';
import { enterRunQueue } from './admission-queue.ts';
import { envelopedRunCommand, resolveRunEnvelope } from './envelope.ts';
import type { RunBudget } from './envelope-contract.ts';
import type { RunEnvelopeManager } from './envelope-stop.ts';
import {
  type RunWorkloadExit,
  RunWorkloadExitSchema,
  RunWorkloadManifestSchema,
} from './workload/contract.ts';
import { RunWorkloadCleanupFailed, RunWorkloadError } from './workload/errors.ts';
import { workloadMemoryRequest } from './workload/headroom.ts';
import {
  workloadJournalArguments,
  workloadOomKillEvidence,
} from './workload/oom-evidence.ts';
import { type RunWorkloadScope, runWorkloadManagerCommand } from './workload/scope.ts';

/** Refusals whose message carries a reading that moves on every ask: the shortage is what is waited for. */
const MEASURED_SHORTAGES: ReadonlySet<string> = new Set([
  'run-workload-headroom-insufficient',
  'run-admission-disk-insufficient',
]);

export interface NodeRunWorkloadOptions {
  /** Every requested resource must fit the node ceiling. Absent: use the full node budget. */
  budget?: RunBudget;
  executable: string;
  args?: string[];
  env?: Record<string, string>;
  envPolicy?: 'ambient' | 'declared-only';
  signal?: AbortSignal;
  cleanupTimeoutMs?: number;
  label: string;
  /** How long the workload stands in the node's line for its place; two hours when not named, `0` refuses at once. */
  wait?: NodeRunWait;
  /** Where the wait is said; standard error by default. */
  report?: (line: string) => void;
  /** Grace before the whole process group is killed; the guard and the launcher share it. */
  killGraceMs?: number;
  profileFile?: string;
  mode: 'disposable' | 'resident';
  guardCommand?: readonly [string, ...string[]];
  cwd: string;
  scratchRoot: string;
  timeoutMs: number;
  install?: ManagedInstall;
  cacheAccess?: 'writer' | 'maintenance';
  io?: 'finite' | 'streaming' | 'pty';
  stdin?: Uint8Array;
  maxStdinBytes?: number;
  maxOutputBytes: number;
  /** Absent: capture stdout/stderr. Given: stream chunks and return empty streams. */
  onOutput?: Extract<CommandOutput, { stream: unknown }>['stream'];
}
export type NodeRunWorkloadOutcome =
  | ({
      status: 'completed';
      admissionId: string;
      budget?: RunBudget;
      exitCode: number | null;
      signal: string | null;
      stdout: Uint8Array;
      stderr: Uint8Array;
    } & RunWorkloadExit)
  | { status: 'refused'; reason: string; detail: string };

/** The program that guards a workload, or the exact reason the caller has none. */
type WorkloadGuard =
  { command: readonly [string, ...string[]] } | { unavailable: string };

async function guardCommand(input: NodeRunWorkloadOptions): Promise<WorkloadGuard> {
  if (input.guardCommand)
    return {
      command: z.tuple([z.string().min(1)], z.string()).parse(input.guardCommand),
    };
  if (import.meta.dir.includes('$bunfs'))
    return {
      unavailable: 'A compiled caller must declare the installed DevKit guardCommand.',
    };
  const missing = `The DevKit guard program ./workload/guard-cli.js is not installed beside ${import.meta.dir}; declare the installed DevKit guardCommand.`;
  let file: string;
  try {
    file = Bun.resolveSync('./workload/guard-cli.js', import.meta.dir);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_MODULE_NOT_FOUND'
    )
      return { unavailable: missing };
    throw error;
  }
  const physical = await stat(file).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return physical?.isFile() && !file.includes('$bunfs')
    ? { command: [process.execPath, '--no-env-file', file] }
    : { unavailable: missing };
}

async function workloadUnitWasOomKilled(
  unit: string,
  manager: RunEnvelopeManager,
): Promise<boolean> {
  const journal = await runFiniteCommand({
    argv: ['/usr/bin/journalctl', ...workloadJournalArguments(unit, manager)],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 65_536 } },
    timeoutMs: 5000,
    // tolerates: journalctl missing or refusing; the transient systemd Result still answers within its window, and a host without a readable journal cannot give the durable record.
  }).catch(() => null);
  const observation = await runWorkloadManagerCommand(
    { unit, manager, phase: 'closing' },
    ['show', unit, '--property=Result', '--value'],
  );
  return workloadOomKillEvidence(
    journal ? commandText(journal, 'stdout', { trim: false }) : '',
    observation.exitCode === 0 ? commandText(observation, 'stdout', { trim: true }) : '',
  );
}

type RefusedWorkloadAdmission = Extract<RunAdmissionOutcome, { status: 'refused' }>;

async function askWorkloadAdmission(admit: () => Promise<RunAdmissionOutcome>): Promise<
  | RunAdmissionOutcome
  | {
      status: 'busy';
      message: string;
      waitsFor?: string;
      behindRaised?: boolean;
      admission: RefusedWorkloadAdmission;
    }
> {
  let outcome: RunAdmissionOutcome;
  try {
    outcome = await admit();
  } catch (error) {
    if (
      error instanceof NodeStateLockTimeoutError &&
      error.lockName === 'run-admissions'
    ) {
      const message = describeAdmissionLockBusy(error);
      const lockRefusal: RefusedWorkloadAdmission = {
        status: 'refused',
        reason: 'run-admission-lock-busy',
        detail: message.replace(/^run-admission-lock-busy:\s*/u, ''),
      };
      return {
        status: 'busy',
        message,
        waitsFor: 'run-admission-lock-busy',
        admission: lockRefusal,
      };
    }
    throw error;
  }
  return outcome.status === 'refused' && admissionWaitsOut(outcome.reason)
    ? {
        status: 'busy',
        message: describeRunAdmission(outcome),
        /* Memory and disk figures move on every ask; what is waited for is the shortage. */
        ...(MEASURED_SHORTAGES.has(outcome.reason) ? { waitsFor: outcome.reason } : {}),
        ...(outcome.behindRaised ? { behindRaised: true } : {}),
        admission: outcome,
      }
    : outcome;
}

/** Finite disposable launches share one admission root and retain it until their cgroup is empty. */
export async function runNodeWorkload(
  input: NodeRunWorkloadOptions,
): Promise<NodeRunWorkloadOutcome> {
  input.signal?.throwIfAborted();
  if (input.io === 'streaming' || input.io === 'pty')
    return {
      status: 'refused',
      reason: 'run-workload-io-unsupported',
      detail: `${input.io} requires a separate execution contract; this launcher reads finite stdin until EOF.`,
    };
  if (input.mode !== 'disposable')
    return {
      status: 'refused',
      reason: 'run-workload-resident-unsupported',
      detail: 'Resident workloads require a separately measured node policy.',
    };
  z.number().int().positive().max(86_400_000).parse(input.timeoutMs);
  z.number().int().positive().parse(input.maxOutputBytes);
  const maxStdinBytes = z
    .number()
    .int()
    .positive()
    .parse(input.maxStdinBytes ?? 1024 * 1024);
  if ((input.stdin?.byteLength ?? 0) > maxStdinBytes)
    throw new RunWorkloadError('run-workload-stdin-budget-exceeded');
  if (process.platform !== 'linux')
    return {
      status: 'refused',
      reason: 'run-workload-platform-unsupported',
      detail: 'This launcher requires Linux systemd and cgroup v2 lifetime evidence.',
    };
  const guard = await guardCommand(input);
  if ('unavailable' in guard)
    return {
      status: 'refused',
      reason: 'run-workload-guard-unavailable',
      detail: guard.unavailable,
    };
  const node = await readNodeRunPolicy(input.profileFile);
  if (!node)
    return {
      status: 'refused',
      reason: 'run-workload-policy-absent',
      detail: 'This node declares no run policy.',
    };
  const envelope = await resolveRunEnvelope({
    policy: node.policy,
    ...(input.budget !== undefined ? { requestedBudget: input.budget } : {}),
  });
  if (envelope.status === 'refused') return envelope;
  if (envelope.wrapper.length === 0)
    return {
      status: 'refused',
      reason: 'run-workload-supervisor-bounded',
      detail: 'The resident supervisor must run outside the disposable scope.',
    };
  const unit = `devkit-workload-${randomUUID()}.scope`;
  const stateRoot = node.policy.admissionRoot ?? node.stateRoot;
  const cacheMode = input.cacheAccess ?? (input.install ? 'writer' : undefined);
  if (cacheMode === 'maintenance' && input.install)
    throw new RunWorkloadError('run-workload-cache-maintenance-install-conflict');
  if (input.cacheAccess && !node.policy.installCacheRoot)
    return {
      status: 'refused',
      reason: 'run-workload-cache-undeclared',
      detail: 'Cache access requires the node-owned installCacheRoot.',
    };
  const scratchBytes = await measureLiveDirectoryBytes(input.scratchRoot);
  if (scratchBytes > envelope.budget.scratchMb * 1024 * 1024)
    return {
      status: 'refused',
      reason: 'run-workload-scratch-exceeded',
      detail: `${scratchBytes} bytes exceed the declared ${envelope.budget.scratchMb} MiB scratch budget.`,
    };
  /* What the place is asked with, fixed before the wait: the node and the envelope it was judged by. */
  const { policy } = node;
  const { budget, manager } = envelope;
  const admitWorkload = (waitId: string | undefined, lockWaitMs: number | undefined) =>
    admitRun({
      stateRoot,
      concurrentRuns: policy.concurrentRuns,
      deliveryLimitMs: deliveryLimitMs(node.policyDirectory),
      ...machineOverload({ policyDirectory: node.policyDirectory, stateRoot }),
      label: input.label,
      cwd: input.cwd,
      ...(waitId === undefined ? {} : { waitId }),
      ...(lockWaitMs === undefined ? {} : { waitMs: lockWaitMs }),
      signal: input.signal,
      workload: { unit, manager: manager, phase: 'pending' },
      memory: workloadMemoryRequest(budget, {
        scratchRoot: input.scratchRoot,
        unit,
        manager,
        ...(policy.placement ? { slice: policy.placement.slice } : {}),
      }),
      disk: {
        scratchRoot: input.scratchRoot,
        bytes: budget.scratchMb * 1024 * 1024,
        reserveBytes: policy.diskReserveBytes ?? 0,
      },
      ...(cacheMode && policy.installCacheRoot
        ? { cache: { root: policy.installCacheRoot, mode: cacheMode } }
        : {}),
    });
  const admission = await standInNodeLine<
    RunAdmissionOutcome,
    { admission: RefusedWorkloadAdmission }
  >({
    label: input.label,
    ...(input.wait ? { wait: input.wait } : {}),
    report: input.report ?? ((line: string) => console.error(line)),
    ...(input.signal ? { signal: input.signal } : {}),
    ask: (waitId, lockWaitMs) =>
      askWorkloadAdmission(() => admitWorkload(waitId, lockWaitMs)),
    enter: async (waitSeconds, lockWaitMs) => {
      const project = await passportProjectOf(input.cwd);
      return enterRunQueue({
        stateRoot,
        label: input.label,
        waitSeconds,
        budget,
        workload: { unit, manager },
        project,
        cwd: input.cwd,
        priority: readNodeRunPriority(project, node.policyDirectory),
        ...(lockWaitMs === undefined ? {} : { waitMs: lockWaitMs }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    refuse: (last, waited) =>
      waited === null
        ? last.admission
        : { ...last.admission, detail: `${last.admission.detail} ${waited}` },
    giveBack: async (outcome) => {
      if (outcome.status === 'admitted') await outcome.release();
    },
  });
  if (admission.status === 'refused') return admission;
  const directory = path.join(stateRoot, 'workloads', admission.admissionId);
  const manifestFile = path.join(directory, 'launch.json');
  const execute = async (): Promise<NodeRunWorkloadOutcome> => {
    await mkdirExactMode(path.dirname(directory), { mode: 0o2770, recursive: true });
    await mkdirExactMode(directory, { mode: 0o700, recursive: false });
    const manifest = RunWorkloadManifestSchema.parse({
      stateRoot,
      admissionId: admission.admissionId,
      unit,
      budget: envelope.budget,
      scratchRoot: input.scratchRoot,
      scratchMb: envelope.budget.scratchMb,
      oomScoreAdjust: node.policy.oomScoreAdjust ?? 0,
      ...(node.policy.diskReserveBytes !== undefined
        ? { diskReserveBytes: node.policy.diskReserveBytes }
        : {}),
      ...(input.install ? { install: input.install } : {}),
      ...(cacheMode && node.policy.installCacheRoot
        ? { installCacheRoot: node.policy.installCacheRoot }
        : {}),
      payload: {
        executable: input.executable,
        args: input.args ?? [],
        cwd: input.cwd,
        env: {
          ...input.env,
          ...(cacheMode && node.policy.installCacheRoot
            ? { BUN_INSTALL_CACHE_DIR: node.policy.installCacheRoot }
            : {}),
        },
        envPolicy: input.envPolicy ?? 'declared-only',
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        maxStdinBytes,
        killGraceMs: input.killGraceMs ?? 100,
        cleanupTimeoutMs: input.cleanupTimeoutMs ?? 2000,
        ...(input.stdin ? { stdin: Buffer.from(input.stdin).toString('base64') } : {}),
      },
    });
    await writeFileAtomic(manifestFile, JSON.stringify(manifest), {
      mode: 0o600,
      durability: 'directory',
    });
    input.signal?.throwIfAborted();
    const [guardExecutable, ...guardArgs] = guard.command;
    const wrapper = envelope.wrapper
      .filter((argument) => argument !== '--collect')
      .map((argument) =>
        argument === `--unit=${envelope.unit}`
          ? `--unit=${unit}`
          : argument === 'systemd-run'
            ? '/usr/bin/systemd-run'
            : argument === 'env'
              ? '/usr/bin/env'
              : argument,
      );
    const marker = wrapper.indexOf('--');
    wrapper.splice(
      marker,
      0,
      '--expand-environment=no',
      `--property=RuntimeMaxSec=${input.timeoutMs / 1000}s`,
      '--property=TimeoutStopSec=1s',
      '--property=OOMPolicy=kill',
    );
    const command = envelopedRunCommand({
      wrapper,
      command: guardExecutable,
      args: [...guardArgs, manifestFile],
    });
    const result = await runFiniteCommand({
      argv: [command.command, ...command.args],
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.cleanupTimeoutMs === undefined
        ? {}
        : { cleanupTimeoutMs: input.cleanupTimeoutMs }),
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: input.onOutput
        ? { stream: input.onOutput, maxBytes: input.maxOutputBytes }
        : { capture: { maxBytes: input.maxOutputBytes } },
      ...(input.killGraceMs === undefined
        ? {}
        : { stop: { target: 'group', graceMs: input.killGraceMs } }),
    });
    const rawOutcome = await readFile(`${manifestFile}.exit`, 'utf8').catch(
      async (error: unknown) => {
        const reason = (await workloadUnitWasOomKilled(unit, envelope.manager))
          ? 'run-workload-memory-exceeded'
          : 'run-workload-guard-outcome-unavailable';
        throw new Error(`${reason}: exit=${result.exitCode}, signal=${result.signal}`, {
          cause: new AggregateError(
            [error, new Error(commandText(result, 'stderr', { trim: false }))],
            'Guard terminated without its outcome',
          ),
        });
      },
    );
    const outcome = RunWorkloadExitSchema.parse(JSON.parse(rawOutcome));
    return {
      status: 'completed',
      admissionId: admission.admissionId,
      budget: envelope.budget,
      ...outcome,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  const failures: unknown[] = [];
  let outcome: NodeRunWorkloadOutcome | undefined;
  try {
    outcome = await execute();
  } catch (error) {
    failures.push(error);
  }
  try {
    /*
     * The scope is started without `--collect` so its result can be read after it ends; one that
     * ended failed (its time limit, a kill) would then stay in the manager's failed list until the
     * host reboots. Its result is read, so it is stopped — which waits for a scope still stopping at
     * its time limit, so the reset is not taken before the failure it is meant to clear — and reset.
     * A unit already collected has nothing to stop or reset.
     */
    const closing: RunWorkloadScope = {
      unit,
      manager: envelope.manager,
      phase: 'closing',
    };
    await runWorkloadManagerCommand(closing, ['stop', unit]);
    await runWorkloadManagerCommand(closing, ['reset-failed', unit]);
    await admission.release();
    await rm(directory, { recursive: true, force: true });
  } catch (cleanup) {
    failures.push(cleanup);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new RunWorkloadCleanupFailed(failures);
  if (!outcome) throw new RunWorkloadError('run-workload-outcome-unavailable');
  return outcome;
}
