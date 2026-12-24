import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { causeTree } from '../terminal/cause-tree.ts';
import { VITE_WATCH_LIMITS } from './vite-watch.ts';

/** Default HTTP probe timeout resilient to heavy build load while staying finite. */
export const DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS = 10_000;

const PS_MAX_BYTES = 4 * 1024 * 1024;

/** Three-state dev server HTTP probe result separating slow answers, silence, and closed ports. */
export type DevServerHttpProbeResult =
  | {
      readonly status: 'answered';
      readonly httpStatus: number;
      readonly elapsedMs: number;
    }
  | { readonly status: 'silent'; readonly elapsedMs: number }
  | { readonly status: 'refused'; readonly elapsedMs: number };

export interface HttpProbeFetchResponse {
  readonly status: number;
  readonly body?: { cancel(): Promise<unknown> } | null;
}

export type HttpProbeFetch = (
  url: string,
  init: { readonly signal: AbortSignal },
) => Promise<HttpProbeFetchResponse>;

export interface HttpProbeOptions {
  readonly fetchImpl?: HttpProbeFetch;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

function isTimeoutOrAbortError(error: unknown): boolean {
  return [...causeTree(error, 3)].some(
    (value) =>
      value instanceof Error &&
      (value.name === 'TimeoutError' || value.name === 'AbortError'),
  );
}

function isConnectionRefusedError(error: unknown): boolean {
  return [...causeTree(error, 3)].some((value) => {
    if (value === null || value === undefined) return false;
    const code = errnoCodeOf(value);
    return code === 'ConnectionRefused' || code === 'ECONNREFUSED';
  });
}

/**
 * Probe a dev server URL and distinguish `answered` (with status & elapsed ms), `silent`
 * (`TimeoutError`/`AbortError`), and `refused` (`ConnectionRefused`/`ECONNREFUSED`).
 */
export async function httpProbeDevServer(
  url: string,
  timeoutMs: number = DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS,
  options: HttpProbeOptions = {},
): Promise<DevServerHttpProbeResult> {
  const now = options.now ?? (() => performance.now());
  const fetchFn: HttpProbeFetch =
    options.fetchImpl ?? ((target, init) => fetch(target, init));
  const probeSignal = options.signal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), options.signal])
    : AbortSignal.timeout(timeoutMs);
  const startedAt = now();
  try {
    const response = await fetchFn(url, { signal: probeSignal });
    await response.body?.cancel();
    return {
      status: 'answered',
      httpStatus: response.status,
      elapsedMs: Math.max(0, now() - startedAt),
    };
  } catch (error) {
    const elapsedMs = Math.max(0, now() - startedAt);
    if (isTimeoutOrAbortError(error)) return { status: 'silent', elapsedMs };
    if (isConnectionRefusedError(error)) return { status: 'refused', elapsedMs };
    return { status: 'silent', elapsedMs };
  }
}

/** Boolean convenience wrapper around `httpProbeDevServer`. */
export async function httpAnswers(
  url: string,
  timeoutMs: number = DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS,
  options: HttpProbeOptions = {},
): Promise<boolean> {
  const result = await httpProbeDevServer(url, timeoutMs, options);
  return result.status === 'answered';
}

/**
 * Parse `ps` cumulative CPU time in milliseconds.
 * Accepts both macOS (`MM:SS.cc`, `HH:MM:SS.cc`, `DD-HH:MM:SS.cc`) and Linux (`HH:MM:SS`,
 * `DD-HH:MM:SS`) formats; returns `null` on malformed input.
 */
export function parseCpuTimeMs(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/u.exec(text.trim());
  if (!match) return null;
  const days = Number(match[1] ?? '0');
  const hours = Number(match[2] ?? '0');
  const minutes = Number(match[3] ?? '0');
  const seconds = Number(match[4] ?? '0');
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
}

/** Parse `ps -axo pid=,ppid=,time=` and collect cumulative CPU ms for `rootPid` and all descendants. */
export function parseProcessTreeCpu(
  psOutput: string,
  rootPid: number,
): Map<number, number> {
  const children = new Map<number, number[]>();
  const cpuByPid = new Map<number, number>();
  for (const line of psOutput.split('\n')) {
    const parts = line.trim().split(/\s+/u);
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const cpuText = parts[2];
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !cpuText) {
      continue;
    }
    const cpuMs = parseCpuTimeMs(cpuText);
    if (cpuMs !== null) cpuByPid.set(pid, cpuMs);
    const existing = children.get(ppid);
    if (existing) existing.push(pid);
    else children.set(ppid, [pid]);
  }
  const treeCpu = new Map<number, number>();
  const visited = new Set<number>([rootPid]);
  const queue = [rootPid];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    const cpuMs = cpuByPid.get(current);
    if (cpuMs !== null && cpuMs !== undefined) treeCpu.set(current, cpuMs);
    for (const child of children.get(current) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
    }
  }
  return treeCpu;
}

export interface TreeCpuShareMeter {
  sample(): Promise<number | null>;
  reset(): void;
}

/**
 * Cumulative per-generation CPU share meter over a process tree.
 * Tracks high-water CPU per PID so newly spawned workers contribute their full CPU and exited
 * workers never cause negative deltas. Call `reset()` when starting a new server generation.
 */
export function createTreeCpuShareMeter(
  readTreeCpu: () => Promise<ReadonlyMap<number, number> | null>,
  now: () => number,
): TreeCpuShareMeter {
  const highWater = new Map<number, number>();
  let lastAt: number | null = null;
  return {
    async sample(): Promise<number | null> {
      const current = await readTreeCpu();
      const at = now();
      if (current === null || current.size === 0) {
        lastAt = null;
        return null;
      }
      if (lastAt === null) {
        highWater.clear();
        for (const [pid, cpuMs] of current) highWater.set(pid, cpuMs);
        lastAt = at;
        return null;
      }
      const elapsedMs = at - lastAt;
      if (elapsedMs <= 0) return null;
      let deltaCpuMs = 0;
      for (const [pid, cpuMs] of current) {
        const previous = highWater.get(pid) ?? 0;
        const delta = Math.max(0, cpuMs - previous);
        if (cpuMs > previous) highWater.set(pid, cpuMs);
        deltaCpuMs += delta;
      }
      lastAt = at;
      return deltaCpuMs / elapsedMs;
    },
    reset(): void {
      highWater.clear();
      lastAt = null;
    },
  };
}

/** Whether a process of the tree runs or stands in the run queue (`R`), from the same `ps` output. */
function treeAsksForCore(psOutput: string, tree: ReadonlyMap<number, number>): boolean {
  return psOutput.split('\n').some((line) => {
    const [pid, , , state] = line.trim().split(/\s+/u);
    return state?.startsWith('R') === true && tree.has(Number(pid));
  });
}

interface ProcessTreeSample {
  /** Cumulative CPU ms by PID. */
  readonly cpu: Map<number, number>;
  readonly asksForCore: boolean;
}

/** Sample cumulative CPU ms for `rootPid` and every descendant via one `ps` call. */
export async function readProcessTreeCpu(
  rootPid: number,
  env?: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = VITE_WATCH_LIMITS.processTableTimeoutMs,
): Promise<Map<number, number> | null> {
  return (await sampleProcessTree(rootPid, env, timeoutMs))?.cpu ?? null;
}

/** The same sample with whether the tree asks for a core. */
export async function sampleProcessTree(
  rootPid: number,
  env?: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = VITE_WATCH_LIMITS.processTableTimeoutMs,
): Promise<ProcessTreeSample | null> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axo', 'pid=,ppid=,time=,state='],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_MAX_BYTES } },
    timeoutMs,
  });
  if (outcome.exitCode !== 0) return null;
  const output = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
  const cpu = parseProcessTreeCpu(output, rootPid);
  return cpu.size > 0 ? { cpu, asksForCore: treeAsksForCore(output, cpu) } : null;
}

/** Find all descendant PIDs of `pids` from a single bounded `ps` snapshot. */
export async function descendantsOfAll(
  pids: readonly number[],
  env?: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = VITE_WATCH_LIMITS.processTableTimeoutMs,
): Promise<number[]> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-axo', 'pid=,ppid='],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_MAX_BYTES } },
    timeoutMs,
  });
  if (outcome.exitCode !== 0) {
    throw new Error(`ps exited ${outcome.exitCode ?? outcome.signal}`);
  }
  const children = new Map<number, number[]>();
  for (const line of commandText(outcome, 'stdout', {
    trim: false,
    invalid: 'replace',
  }).split('\n')) {
    const parts = line.trim().split(/\s+/u);
    const child = Number(parts[0]);
    const parent = Number(parts[1]);
    if (
      !Number.isInteger(child) ||
      child <= 0 ||
      !Number.isInteger(parent) ||
      parent <= 0
    ) {
      continue;
    }
    const existing = children.get(parent);
    if (existing) existing.push(child);
    else children.set(parent, [child]);
  }
  const found: number[] = [];
  const seen = new Set<number>(pids);
  const queue = [...pids];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

export type TreeSignal = 'SIGTERM' | 'SIGKILL' | 'SIGSTOP' | 'SIGCONT';

export function signalProcessList(pids: readonly number[], signal: TreeSignal): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (errnoCodeOf(error) !== 'ESRCH') throw error;
    }
  }
}

export interface FrozenTreePorts {
  descendantsOf(pids: readonly number[]): Promise<number[]>;
  signal(pids: readonly number[], signal: TreeSignal): void;
}

/**
 * Freeze (`SIGSTOP`) the process tree rooted at `leader` iteratively until no new forked
 * descendants appear, ensuring no child escapes supervision during shutdown.
 */
export async function frozenTree(
  leader: number,
  known: readonly number[],
  ports?: FrozenTreePorts,
): Promise<number[]> {
  const activePorts: FrozenTreePorts = ports ?? {
    descendantsOf: (pids) => descendantsOfAll(pids),
    signal: signalProcessList,
  };
  const tree = new Set<number>();
  let fresh = [leader, ...known];
  try {
    while (fresh.length > 0) {
      for (const pid of fresh) tree.add(pid);
      activePorts.signal(fresh, 'SIGSTOP');
      const discovered = await activePorts.descendantsOf([...tree]);
      fresh = discovered.filter((pid) => !tree.has(pid));
    }
  } catch (error) {
    if (tree.size > 0) {
      const stopped = [...tree];
      try {
        activePorts.signal(stopped, 'SIGCONT');
      } catch {
        for (const pid of stopped) {
          try {
            activePorts.signal([pid], 'SIGCONT');
          } catch {
            // tolerates: continue thawing remaining stopped PIDs even if one refuses SIGCONT.
          }
        }
      }
    }
    throw error;
  }
  return [...tree];
}
