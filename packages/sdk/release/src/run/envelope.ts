import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { ownCgroup } from '../system/cgroup-memory.ts';
import { runShareRefusal } from './envelope-share.ts';
import {
  type RunEnvelopeManager,
  runEnvelopeManagerArgument,
  runEnvelopeManagerCommand,
  userManagerPrefix,
} from './envelope-stop.ts';
import { workloadBudget } from './workload/budget.ts';

/**
 * An ephemeral deployment is the only class of load on a machine with no
 * resource envelope, and both times a shared host fell over it came from there.
 *
 * The deployment profiles gave a gate run its own bindings — ports, state root,
 * a temporary database, a TTL — which is enough for two runs not to see each
 * other and not nearly enough for them not to kill the machine: bindings say
 * what a run may *reach*, never what it may *consume*. Managed applications
 * have carried CPU and memory quotas in their rendered units all along. A gate
 * run is the same kind of deployment, only ephemeral, so it gets the same kind
 * of envelope.
 *
 * Resource ceilings are node policy. An operation may request smaller limits;
 * placement, concurrency and the combined share remain the node's decision.
 */
export const RunBudgetSchema = z.strictObject({
  /** The run dies at this ceiling. The host does not. */
  memoryMb: z.number().int().positive(),
  /**
   * In systemd's units, where 100% is one core: a run allowed two cores
   * declares 200%. Capping this at 100 would have meant every run on every
   * machine is single-core, which is not a budget so much as a handicap.
   */
  cpuPercent: z.number().positive(),
  /** How much its own scratch root may hold before the run is failed. */
  scratchMb: z.number().int().positive(),
});
export type RunBudget = z.infer<typeof RunBudgetSchema>;

/**
 * What the node allows runs to take *together*, in the current `node-run-envelope/v2` shape.
 *
 * A per-run budget alone does not stop two runs from taking the machine: two runs at 99% CPU
 * each are within their budgets and the host is still gone. The share is what makes "two runs
 * cannot do this by construction" a construction rather than a hope, and there is one of it:
 * `placement.slicePercent` divides the slice's memory and its CPU alike
 * (`run/envelope-share.ts`). Whether a policy fits is not decidable here — the budget is in
 * systemd's per-core units and the capacity needs the core count and the slice's limits — so
 * it is decided in `resolveRunEnvelope`, where those are known.
 */
export const RunEnvelopePolicySchema = z.strictObject({
  budget: RunBudgetSchema,
  /** Disposable children do not inherit the caller's control-plane OOM protection. */
  oomScoreAdjust: z.number().int().min(0).max(1000).optional(),
  concurrentRuns: z.number().int().positive(),
  /** Free bytes retained after all outstanding scratch allocations on this filesystem. */
  diskReserveBytes: z.number().int().nonnegative().optional(),
  /** Existing node-owned Bun cache; managed writers and maintenance share admission. */
  installCacheRoot: z.string().startsWith('/').optional(),
  /**
   * Where runs register to be counted against `concurrentRuns`, when that is not
   * the node's state root.
   *
   * The envelope exists for unprivileged runs — a release gate runs as its own
   * user — and the node state root is root's, so such a run could not register
   * at all and failed with `EACCES` before its first test. The operator names a
   * directory the run's user may write; absent, the state root is used as before.
   */
  admissionRoot: z.string().startsWith('/').optional(),
  /**
   * Where the run's scope lives, when not in the caller's own user manager.
   *
   * A user scope lands in `user.slice`, and a host that caps that slice for the
   * people logged into it — their shells and editors — has no room left there
   * for a gate: the kernel's memcg killer fired on the shared slice and took the
   * gate with it. `system` places the scope in the named slice of the system
   * manager instead. Only root can open it; an unprivileged run started inside
   * such a scope by root recognises it and does not open another.
   */
  placement: z
    .strictObject({
      manager: z.literal('system'),
      slice: z.string().regex(/^[A-Za-z0-9_.-]+\.slice$/, {
        error: 'is a systemd slice name such as dev-workload.slice',
      }),
      /**
       * The part of the slice that every run together may hold, of its memory and of its CPU alike.
       *
       * The slice is shared with the node's other tenants, and the slice's limits, not the
       * machine's, are what kill a run. Absent, no share of the slice is checked: memory is
       * not checked at all and the CPU budget is judged against the whole machine.
       */
      slicePercent: z.number().positive().max(100).optional(),
    })
    .optional(),
});
export type RunEnvelopePolicy = z.infer<typeof RunEnvelopePolicySchema>;

/** What each bound of an envelope means, so a refusal can say what was attempted. */
const RUN_BOUND_ENFORCEMENT: Readonly<Record<string, string>> = {
  memory: 'the run executes inside a scope whose MemoryMax kills the run, not the host',
  cpu: 'the run executes inside a scope whose CPUQuota caps it below the machine',
  scratch: 'the run measures its own scratch root and fails itself at the ceiling',
};

export interface RunEnvelopeProbe {
  /** Whether this node can put an unprivileged process inside a limited scope. */
  scopeLimits(): Promise<boolean>;
}

/**
 * A name for the transient unit, so that the run can be addressed as a whole.
 *
 * Without one, systemd invents a name and the only handle left is the pid of
 * the process we started — which is the handle that turned out not to be a
 * handle: a signal to it stops one process, and a run is a tree of them inside
 * one cgroup.
 */
export function runEnvelopeUnitName(label: string): string {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  return `${label}-${suffix}.scope`;
}

/**
 * The command prefix that imposes the envelope.
 *
 * `--user --scope` is what makes it available to an unprivileged run: a user
 * manager owns the slice, so no privilege is needed to place a process under a
 * limit that the kernel — not the process — enforces. `--collect` removes the
 * transient unit when it exits, so a machine does not accumulate the record of
 * every gate run that ever failed.
 *
 * `--unit` is what makes the run stoppable. `systemd-run --scope` execs into
 * the command, so the pid we hold is the payload's own — but a payload that
 * forks is a cgroup, and killing its first process leaves the rest of it
 * running. Naming the unit means the run can be stopped by naming the run.
 */
export function runEnvelopeCommand(
  budget: RunBudget,
  options: {
    unit?: string;
    manager?: RunEnvelopeManager;
    slice?: string;
    /** The longest the unit may live; systemd stops it then, whoever is or is not still watching. */
    runtimeMaxSeconds?: number;
    /** The scope's share of contended CPU against its siblings in the slice (systemd default 100). */
    cpuWeight?: number;
  } = {},
): string[] {
  return [
    'systemd-run',
    ...runEnvelopeManagerArgument(options.manager ?? 'user'),
    '--scope',
    '--quiet',
    '--collect',
    /* systemd 254 and later expand `$VAR` and `${VAR}` in the command line; a run gets its arguments as given. */
    '--expand-environment=no',
    ...(options.slice ? [`--slice=${options.slice}`] : []),
    ...(options.unit ? [`--unit=${options.unit}`] : []),
    `--property=MemoryMax=${budget.memoryMb}M`,
    '--property=MemorySwapMax=0',
    `--property=CPUQuota=${budget.cpuPercent}%`,
    ...(options.runtimeMaxSeconds === undefined
      ? []
      : [`--property=RuntimeMaxSec=${options.runtimeMaxSeconds}`]),
    ...(options.cpuWeight === undefined
      ? []
      : [`--property=CPUWeight=${options.cpuWeight}`]),
    '--',
  ];
}

export function createDefaultRunEnvelopeProbe(
  options: { slice?: string } = {},
): RunEnvelopeProbe {
  const manager: RunEnvelopeManager = options.slice ? 'system' : 'user';
  return {
    async scopeLimits() {
      // tolerates: a probe command that cannot run; the envelope is then reported as not granted, which is the refusing answer.
      const outcome = await runStageCommand({
        ...runEnvelopeManagerCommand(manager, 'systemd-run', [
          '--scope',
          '--quiet',
          '--collect',
          /* A systemd without the flag (before 254) cannot pass arguments unexpanded: not granted. */
          '--expand-environment=no',
          ...(options.slice ? [`--slice=${options.slice}`] : []),
          '--',
          'true',
        ]),
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      }).catch(() => null);
      return outcome?.exitCode === 0;
    },
  };
}

/** Why an envelope that parsed was still not granted. */
type RunEnvelopeRefusal =
  | 'run-workload-budget-exceeded'
  | 'run-envelope-unenforceable'
  | 'run-envelope-exceeds-machine'
  | 'run-envelope-exceeds-slice'
  | 'run-envelope-slice-unbounded'
  | 'run-envelope-slice-unreadable';

export type RunEnvelopeResolution =
  | {
      status: 'bounded';
      budget: RunBudget;
      /** The manager that owns the unit, which is the one that can stop it. */
      manager: RunEnvelopeManager;
      /** Command prefix the run executes behind. */
      wrapper: readonly string[];
      /** The transient unit the run lives in, and the only way to stop all of it. */
      unit: string;
      /** What this node still cannot hold the run to, stated rather than assumed. */
      unbounded: readonly string[];
    }
  | {
      status: 'refused';
      reason: RunEnvelopeRefusal;
      detail: string;
    };

/**
 * Decide what this node can impose on a run, and refuse rather than degrade.
 *
 * The same rule the build bounds already follow: a bound is imposed by denying
 * the resource, and a node that cannot deny it does not run anyway while
 * recording that it did. The refusal names what was attempted, so an operator
 * either installs the missing capability or narrows the policy on purpose.
 */
const RunEnvelopeUnitSchema = z.string().regex(/^devkit-run-[0-9a-f]{12}\.scope$/);

export async function resolveRunEnvelope(input: {
  policy: RunEnvelopePolicy;
  /** A smaller operation budget; node policy still governs placement, concurrency and share. */
  requestedBudget?: RunBudget;
  probe?: RunEnvelopeProbe;
  machineCpuCount?: number;
  /** This process's cgroup path, for recognising a scope it was started in. */
  cgroup?: string | null;
  /** How long the scope this opens may live. Absent: the scope lives as long as its run. */
  runtimeMaxSeconds?: number;
  /**
   * The share of contended CPU the scope this opens takes against the other scopes of its slice,
   * which systemd weighs at 100 each. Absent: the same weight as they have.
   */
  cpuWeight?: number;
  /** Pre-chosen run scope unit name to preserve one scope identity across queue wait and admission. */
  unit?: string;
  /** Where the cgroup hierarchy is mounted; a test points it at a fixture tree. */
  cgroupRoot?: string;
}): Promise<RunEnvelopeResolution> {
  const policy = RunEnvelopePolicySchema.parse(input.policy);
  const chosen = workloadBudget(
    policy.budget,
    input.requestedBudget === undefined
      ? undefined
      : RunBudgetSchema.parse(input.requestedBudget),
  );
  if (chosen.status === 'refused') return chosen;
  const budget = chosen.budget;
  const placement = policy.placement;
  const overShare = await runShareRefusal({
    policy,
    cpus: input.machineCpuCount ?? os.cpus().length,
    sliceDirectory: placement
      ? path.join(input.cgroupRoot ?? '/sys/fs/cgroup', sliceCgroupPath(placement.slice))
      : null,
  });
  if (overShare) return { status: 'refused', ...overShare };
  if (placement) {
    const held = heldRunScope(
      input.cgroup === undefined ? ownCgroup() : input.cgroup,
      placement.slice,
    );
    if (held !== null) {
      if (input.requestedBudget !== undefined)
        return {
          status: 'refused',
          reason: 'run-envelope-unenforceable',
          detail:
            'An operation budget cannot be enforced by reusing a held scope. Start the disposable workload outside that scope.',
        };
      return {
        status: 'bounded',
        budget,
        manager: 'system',
        unit: held,
        wrapper: [],
        unbounded: RUN_UNBOUNDED,
      };
    }
  }
  const probe =
    input.probe ??
    createDefaultRunEnvelopeProbe(placement ? { slice: placement.slice } : {});
  if (!(await probe.scopeLimits())) {
    return {
      status: 'refused',
      reason: 'run-envelope-unenforceable',
      detail: `This node cannot place a run inside a limited scope: ${RUN_BOUND_ENFORCEMENT.memory} is unavailable here, and running anyway would give a run the whole machine while claiming a budget.`,
    };
  }
  const unit =
    input.unit !== undefined
      ? RunEnvelopeUnitSchema.parse(input.unit)
      : runEnvelopeUnitName('devkit-run');
  if (placement)
    return {
      status: 'bounded',
      budget,
      manager: 'system',
      unit,
      wrapper: runEnvelopeCommand(budget, {
        unit,
        manager: 'system',
        slice: placement.slice,
        ...(input.runtimeMaxSeconds === undefined
          ? {}
          : { runtimeMaxSeconds: input.runtimeMaxSeconds }),
        ...(input.cpuWeight === undefined ? {} : { cpuWeight: input.cpuWeight }),
      }),
      unbounded: RUN_UNBOUNDED,
    };
  return {
    status: 'bounded',
    budget,
    manager: 'user',
    unit,
    wrapper: [
      ...userManagerPrefix('user'),
      ...runEnvelopeCommand(budget, {
        unit,
        ...(input.runtimeMaxSeconds === undefined
          ? {}
          : { runtimeMaxSeconds: input.runtimeMaxSeconds }),
        ...(input.cpuWeight === undefined ? {} : { cpuWeight: input.cpuWeight }),
      }),
    ],
    unbounded: RUN_UNBOUNDED,
  };
}

/*
 * Disk is measured, not denied. A hard ceiling on a directory needs a filesystem
 * quota or a sized tmpfs, and both need privileges an unprivileged run does not
 * have — so the run watches its own scratch and fails itself, which stops the run
 * rather than the machine but only at the moment it looks. Named rather than
 * implied, because the difference between "denied" and "noticed" is exactly what
 * an operator needs to know.
 */
const RUN_UNBOUNDED: readonly string[] = [
  'disk writes outside the run scratch root',
  'scratch growth between two measurements',
];

/** The cgroup path systemd gives a slice: `dev-workload.slice` is `dev.slice/dev-workload.slice`. */
export function sliceCgroupPath(slice: string): string {
  const parts = slice.slice(0, -'.slice'.length).split('-');
  return parts
    .map((_, index) => `${parts.slice(0, index + 1).join('-')}.slice`)
    .join('/');
}

/**
 * The run scope this process already lives in, when root opened one for it.
 *
 * Only a scope named like one this module opens, directly in the declared
 * slice, counts: any other cgroup is not a budget anybody imposed.
 */
export function heldRunScope(cgroup: string | null, slice: string): string | null {
  if (cgroup === null) return null;
  const match = new RegExp(
    `^/${sliceCgroupPath(slice).replaceAll('.', '\\.')}/(devkit-run-[0-9a-f]{12}\\.scope)$`,
  ).exec(cgroup);
  return match?.[1] ?? null;
}

/** Run a command inside the resolved envelope. */
export function envelopedRunCommand(input: {
  wrapper: readonly string[];
  command: string;
  args: readonly string[];
}): { command: string; args: string[] } {
  const head = input.wrapper[0];
  if (head === undefined) return { command: input.command, args: [...input.args] };
  return {
    command: head,
    args: [...input.wrapper.slice(1), input.command, ...input.args],
  };
}

export function describeRunEnvelope(resolution: RunEnvelopeResolution): string {
  if (resolution.status === 'refused') {
    return `${resolution.reason}: ${resolution.detail}`;
  }
  return `run envelope: ${resolution.budget.memoryMb}MiB memory, ${resolution.budget.cpuPercent}% CPU, ${resolution.budget.scratchMb}MiB scratch; still unbounded — ${resolution.unbounded.join(', ')}`;
}
