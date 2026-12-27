import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import type { RunEnvelopePolicy } from './envelope-contract.ts';

/** A policy that does not fit the room it names; the resolver turns it into a refusal. */
interface RunShareRefusal {
  reason:
    | 'run-envelope-exceeds-machine'
    | 'run-envelope-exceeds-slice'
    | 'run-envelope-slice-unbounded'
    | 'run-envelope-slice-unreadable';
  detail: string;
}

/**
 * The one share every run together may hold, applied to both limits.
 *
 * `placement.slicePercent` is a fraction of the slice, and it divides the slice's memory
 * (`memory.max`) and its CPU capacity (`cpu.max`, the machine's cores when the slice has no
 * quota) alike: an operator reading the node file sees one figure and that figure acts on
 * both. CPU first, as the machine bound always was, then memory. Without a slice share the CPU
 * budget is judged against the whole machine.
 */
export async function runShareRefusal(input: {
  policy: RunEnvelopePolicy;
  cpus: number;
  /** The slice's cgroup directory when the policy places runs in one. */
  sliceDirectory: string | null;
}): Promise<RunShareRefusal | null> {
  const slicePercent = input.policy.placement?.slicePercent;
  if (slicePercent === undefined || input.sliceDirectory === null)
    return machineCpuRefusal(input.policy, input.cpus);
  const slice = input.policy.placement?.slice ?? '';
  const capacity = await sliceCpuCapacityPercent(input.sliceDirectory, slice, input.cpus);
  if (typeof capacity !== 'number') return capacity;
  const requested = input.policy.budget.cpuPercent * input.policy.concurrentRuns;
  if (requested > (capacity * slicePercent) / 100)
    return {
      reason: 'run-envelope-exceeds-slice',
      detail: `${input.policy.concurrentRuns} run(s) at ${input.policy.budget.cpuPercent}% CPU each ask for ${requested}% of ${slice}, which can use ${capacity}% CPU, past the ${slicePercent}% share this node reserves for runs.`,
    };
  return sliceMemoryRefusal(input.policy, input.sliceDirectory, slicePercent);
}

function machineCpuRefusal(
  policy: RunEnvelopePolicy,
  cpus: number,
): RunShareRefusal | null {
  const requested = policy.budget.cpuPercent * policy.concurrentRuns;
  if (requested <= cpus * 100) return null;
  return {
    reason: 'run-envelope-exceeds-machine',
    detail: `${policy.concurrentRuns} runs at ${policy.budget.cpuPercent}% CPU each ask for ${requested}% of a machine with ${cpus} core(s), past its capacity.`,
  };
}

/**
 * What the slice may use of the machine's CPU, in systemd's per-core units.
 *
 * A slice with no `cpu.max` (the controller is not enabled for it) or with the quota `max`
 * has the machine's cores. A quota larger than the machine is capped to it. Content that is
 * not a quota cannot be divided, and a share that is skipped when it cannot be computed is
 * a share nobody enforces.
 */
async function sliceCpuCapacityPercent(
  directory: string,
  slice: string,
  cpus: number,
): Promise<number | RunShareRefusal> {
  const file = path.join(directory, 'cpu.max');
  const machine = cpus * 100;
  const raw = await readFile(file, 'utf8').catch((error: unknown) => ({ error }));
  if (typeof raw !== 'string') {
    // tolerates: a slice without a `cpu.max` file has no CPU quota, so its capacity is the machine's; any other read failure is refused below.
    if (isMissing(raw.error)) return machine;
    return {
      reason: 'run-envelope-slice-unreadable',
      detail: `The CPU limit of ${slice} cannot be read from ${file}, so the share this node reserves for runs cannot be checked.`,
    };
  }
  const [quota, period] = raw.trim().split(/\s+/u);
  if (quota === 'max') return machine;
  const quotaUs = Number(quota);
  const periodUs = Number(period);
  if (!(quotaUs > 0) || !(periodUs > 0) || !Number.isFinite(quotaUs / periodUs))
    return {
      reason: 'run-envelope-slice-unreadable',
      detail: `The CPU limit of ${slice} reads ${JSON.stringify(raw.trim())}, which is not a quota, so the share cannot be checked.`,
    };
  return Math.min(machine, (quotaUs / periodUs) * 100);
}

/**
 * Whether the runs together fit in the share of the slice's memory this node reserves for them.
 *
 * The slice's own `memory.max` is read where the kernel keeps it, because the limit is what
 * kills a run and a copy of it in the policy would drift from the host. A slice with no limit
 * has no share to divide, and one whose limit cannot be read cannot be checked: both refuse by
 * name.
 */
async function sliceMemoryRefusal(
  policy: RunEnvelopePolicy,
  directory: string,
  slicePercent: number,
): Promise<RunShareRefusal | null> {
  const slice = policy.placement?.slice ?? '';
  const file = path.join(directory, 'memory.max');
  const raw = await readFile(file, 'utf8').catch((error: unknown) => ({ error }));
  if (typeof raw !== 'string')
    return {
      reason: 'run-envelope-slice-unreadable',
      detail: `The memory limit of ${slice} cannot be read from ${file}, so the ${slicePercent}% share this node reserves for runs cannot be checked.`,
    };
  if (raw.trim() === 'max')
    return {
      reason: 'run-envelope-slice-unbounded',
      detail: `${slice} has no memory limit, so there is no ${slicePercent}% share of it to reserve for runs.`,
    };
  const limit = Number(raw.trim());
  if (!Number.isFinite(limit) || limit <= 0)
    return {
      reason: 'run-envelope-slice-unreadable',
      detail: `The memory limit of ${slice} reads ${JSON.stringify(raw.trim())}, which is not a size, so the ${slicePercent}% share cannot be checked.`,
    };
  const requested = policy.budget.memoryMb * 1_024 * 1_024 * policy.concurrentRuns;
  if (requested <= (limit * slicePercent) / 100) return null;
  const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  return {
    reason: 'run-envelope-exceeds-slice',
    detail: `${policy.concurrentRuns} run(s) at ${policy.budget.memoryMb} MiB each ask ${((100 * requested) / limit).toFixed(1)}% of ${slice} (${gib(limit)} GiB), past the ${slicePercent}% share this node reserves for runs.`,
  };
}
