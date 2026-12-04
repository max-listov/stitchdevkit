import { cpus, loadavg } from 'node:os';

/** Load-per-CPU ratio at or above which the machine is treated as saturated for update steps. */
export const NODE_UPDATE_HIGH_LOAD_PER_CPU = 1;

/** Upper bound on load-based timeout scaling so a genuine hang still terminates inside the install budget. */
export const NODE_UPDATE_LOAD_TIMEOUT_MAX_MULTIPLIER = 4;

export interface NodeLoadSnapshot {
  readonly load1: number;
  readonly load5: number;
  readonly load15: number;
  readonly cpus: number;
  readonly loadPerCpu: number;
}

export interface NodeLoadDeps {
  readonly loadavg?: () => readonly number[];
  readonly cpuCount?: () => number;
}

/** Measures host load averages normalized by available CPU count. */
export function sampleNodeLoad(deps: NodeLoadDeps = {}): NodeLoadSnapshot {
  const averages = (deps.loadavg ?? loadavg)();
  const load1 = Math.max(0, averages[0] ?? 0);
  const load5 = Math.max(0, averages[1] ?? 0);
  const load15 = Math.max(0, averages[2] ?? 0);
  const count = Math.max(1, Math.trunc((deps.cpuCount ?? (() => cpus().length))()));
  const loadPerCpu = Math.max(load1, load5) / count;
  return {
    load1,
    load5,
    load15,
    cpus: count,
    loadPerCpu,
  };
}

/** True when recent load averages saturate or exceed the machine's CPU count. */
export function isNodeUnderLoad(sample: NodeLoadSnapshot): boolean {
  return sample.loadPerCpu >= NODE_UPDATE_HIGH_LOAD_PER_CPU;
}

/**
 * Scales a short step timeout proportionally when the machine is under load, while leaving an
 * idle machine at its exact base timeout so genuine hangs fail fast.
 */
export function loadAdjustedTimeoutMs(
  baseMs: number,
  options: {
    sample?: NodeLoadSnapshot;
    maxMs?: number;
    maxMultiplier?: number;
  } = {},
): number {
  const sample = options.sample ?? sampleNodeLoad();
  const maxMultiplier = options.maxMultiplier ?? NODE_UPDATE_LOAD_TIMEOUT_MAX_MULTIPLIER;
  const maxMs = options.maxMs ?? baseMs * maxMultiplier;
  if (sample.loadPerCpu <= NODE_UPDATE_HIGH_LOAD_PER_CPU) return baseMs;
  const multiplier = Math.min(maxMultiplier, Math.ceil(sample.loadPerCpu));
  return Math.min(maxMs, Math.round(baseMs * multiplier));
}

/** Compact single-line load summary for node update logs and failure records. */
export function formatNodeLoad(sample: NodeLoadSnapshot): string {
  return `load=${sample.load1.toFixed(2)}/${sample.load5.toFixed(2)}/${sample.load15.toFixed(2)} cpus=${sample.cpus} (${sample.loadPerCpu.toFixed(2)}/core)`;
}
