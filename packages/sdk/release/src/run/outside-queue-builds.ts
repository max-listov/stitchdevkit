import { programNameOf } from '../../../src/process-names.ts';
import type { OutsideQueuePolicy } from '../node/settings/contract.ts';
import { sampleNodeLoad } from '../node/update/load-budget.ts';
import { listProcessColumns } from '../node/update/process-table.ts';
import {
  COMMAND_CHARACTERS,
  NAMED_PROCESSES,
  type OutsideQueueFinding,
} from './outside-queue.ts';

/** A compiler lives for seconds: the table is read this often, so that one is seen before it ends. */
const SAMPLE_INTERVAL_MS = 1000;

/** Compilers, linkers and build tools whose name alone says a build. */
const BUILD_PROGRAMS = new Set(
  'swift-frontend swiftc swift-driver swift-build swift-test xcodebuild SWBBuildService clang clang++ ld cargo rustc gradle gradlew bazel ninja cmake esbuild webpack rollup tsc tsgo vitest next-build'.split(
    ' ',
  ),
);
/** Programs that build or test only under these subcommands. */
const BUILD_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  swift: new Set(['build', 'test']),
  bun: new Set(['build', 'test']),
  go: new Set(['build', 'test', 'install']),
  next: new Set(['build']),
  vite: new Set(['build']),
  playwright: new Set(['test']),
};
/** A build tool that serves an editor or waits for edits is a resident, not a build. */
const RESIDENT_FLAGS = new Set(['--lsp', '--watch', 'lsp']);
/** The tools whose `-w` is `--watch`; to a compiler it silences warnings. */
const WATCHERS = new Set(['tsc', 'tsgo', 'webpack', 'rollup', 'vite', 'vitest']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
/** Programs that run a named script, so the build under one is its work. */
const SCRIPT_RUNNERS = new Set(
  'bun bunx node npm npx pnpm yarn deno python python3 ruby make xcrun sudo env time nice'.split(
    ' ',
  ),
);
const INTERPRETERS = new Set(['bun', 'bunx', 'node', 'npx', 'deno']);

/** Gradle's own processes and the Kotlin compiler it keeps running, by their main class. */
const JAVA_BUILD = /^org\.(?:gradle|jetbrains\.kotlin\.daemon)\./;
/** The processes Gradle keeps from one build to the next. They belong to no build's process tree. */
const GRADLE_DAEMON = /\sorg\.(?:gradle\.launcher\.daemon|jetbrains\.kotlin\.daemon)\./;
/** What asks such a process to build, and stays until it has. */
const GRADLE_CLIENT =
  /\s(?:-classpath|-cp|-jar)\s\S*gradle-(?:wrapper|launcher|gradle-cli)\S*\.jar|\sorg\.gradle\.(?:wrapper\.GradleWrapperMain|launcher\.GradleMain)/;

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  memoryBytes: number;
  cpuSeconds: number;
  command: string;
}

const PROCESS_COLUMNS = 'pid=,ppid=,pgid=,rss=,time=,args=';

/** `[[days-]hours:]minutes:seconds[.hundredths]`, the forms of `ps` on macOS and Linux. */
function cpuSeconds(time: string): number {
  const [days, clock] = time.includes('-') ? time.split('-') : ['0', time];
  return (
    (clock ?? '').split(':').reduce((total, part) => total * 60 + Number(part), 0) +
    Number(days) * 86_400
  );
}

function processRows(listing: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of listing.split('\n')) {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+((?:\d+-)?[\d:]+(?:\.\d+)?)\s+(\S.*)$/.exec(
        line,
      );
    if (!match?.[5] || !match[6]) continue;
    const pid = Number(match[1]);
    rows.set(pid, {
      pid,
      parent: Number(match[2]),
      group: Number(match[3]),
      memoryBytes: Number(match[4]) * 1024,
      cpuSeconds: cpuSeconds(match[5]),
      command: match[6],
    });
  }
  return rows;
}

function programName(word: string | undefined): string {
  return programNameOf(word ?? '').replace(/\.[cm]?[jt]s$/, '');
}

/** Whether a command line is a build or a test run; its CPU decides whether it is a heavy one. */
export function isBuildCommand(command: string): boolean {
  const words = command.split(/\s+/);
  if (words.some((word) => RESIDENT_FLAGS.has(word))) return false;
  const builds = (from: number): boolean => {
    const name = programName(words[from]);
    if (WATCHERS.has(name) && words.includes('-w')) return false;
    if (BUILD_PROGRAMS.has(name)) return true;
    return BUILD_SUBCOMMANDS[name]?.has(words[from + 1] ?? '') ?? false;
  };
  if (builds(0)) return true;
  const program = programName(words[0]);
  if (program === 'java') return words.some((word) => JAVA_BUILD.test(word));
  if (!INTERPRETERS.has(program)) return false;
  /* `node node_modules/.bin/next build`: the tool is the first word that is not a flag or a verb. */
  const tool = words.findIndex(
    (word, index) => index > 0 && !word.startsWith('-') && word !== 'run' && word !== 'x',
  );
  return tool > 0 && builds(tool);
}

/**
 * What a command line is to the build under it: the script that started it (`named`), a shell that
 * only carried it there (`carried`), or the session, editor or daemon it was started from (`null`).
 */
function roleAbove(command: string): 'named' | 'carried' | null {
  const [program, ...rest] = command.split(/\s+/);
  const name = programName(program);
  if (SHELLS.has(name)) {
    if (rest.some((word) => /^-[a-z]*c$/.test(word))) return 'carried';
    return rest.some((word) => !word.startsWith('-')) ? 'named' : null;
  }
  return rest.length > 0 && SCRIPT_RUNNERS.has(name) ? 'named' : null;
}

/** Each process that builds, by the command that started the build. */
function buildRoots(rows: ReadonlyMap<number, ProcessRow>, queued: ReadonlySet<number>) {
  const roots = new Set<number>();
  for (const row of rows.values()) {
    if (queued.has(row.pid) || !isBuildCommand(row.command)) continue;
    let root = row;
    const seen = new Set([row.pid]);
    let above = rows.get(row.parent);
    while (above && !seen.has(above.pid)) {
      seen.add(above.pid);
      const role = isBuildCommand(above.command) ? 'named' : roleAbove(above.command);
      if (role === null) break;
      if (role === 'named') root = above;
      above = rows.get(above.parent);
    }
    roots.add(root.pid);
  }
  return roots;
}

/** The nearest process of `among` at or above `pid`, or `null`. */
function nearestAbove(
  rows: ReadonlyMap<number, ProcessRow>,
  pid: number,
  among: ReadonlySet<number>,
): number | null {
  const seen = new Set<number>();
  for (let row = rows.get(pid); row && !seen.has(row.pid); row = rows.get(row.parent)) {
    if (among.has(row.pid)) return row.pid;
    seen.add(row.pid);
  }
  return null;
}

/**
 * Adds to `queued` every process that works for a holder of a run place: what the holder started,
 * and what left the holder's tree but stayed in a process group the holder's tree opened.
 */
function addQueued(
  rows: ReadonlyMap<number, ProcessRow>,
  holders: ReadonlySet<number>,
  queued: Set<number>,
): void {
  const callerGroups = new Set([...holders].map((pid) => rows.get(pid)?.group));
  const groups = new Set<number>();
  for (const row of rows.values()) {
    if (!queued.has(row.pid) && nearestAbove(rows, row.pid, holders) === null) continue;
    queued.add(row.pid);
    if (!callerGroups.has(row.group)) groups.add(row.group);
  }
  for (const row of rows.values()) if (groups.has(row.group)) queued.add(row.pid);
  addQueuedDaemons(rows, queued);
}

/**
 * A build daemon was started by an earlier build and works for whoever asks it now. While every client
 * that asks holds a place in the queue, the daemon's work is the queue's; with a client outside, or none
 * to be seen, it is named like any other build.
 */
function addQueuedDaemons(
  rows: ReadonlyMap<number, ProcessRow>,
  queued: Set<number>,
): void {
  const clients = [...rows.values()].filter(
    (row) => !GRADLE_DAEMON.test(row.command) && GRADLE_CLIENT.test(row.command),
  );
  if (clients.length === 0 || clients.some((client) => !queued.has(client.pid))) return;
  const daemons = new Set(
    [...rows.values()]
      .filter((row) => GRADLE_DAEMON.test(row.command))
      .map((row) => row.pid),
  );
  for (const row of rows.values())
    if (nearestAbove(rows, row.pid, daemons) !== null) queued.add(row.pid);
}

/** A command line as it is named: a Java program by its main class, not by the options before it. */
function namedCommand(command: string): string {
  const words = command.split(/\s+/);
  const main = words.findIndex((word) => JAVA_BUILD.test(word));
  const named =
    programName(words[0]) === 'java' && main > 0
      ? ['java', ...words.slice(main)].join(' ')
      : command;
  return named.slice(0, COMMAND_CHARACTERS);
}

/**
 * Heavy builds and test runs that hold no place in the queue of a node without cgroups.
 *
 * macOS keeps no account per session, so the process table is the account: each build is one
 * command with everything it started, and what a holder of a run place started is the queue. Only
 * builds and test runs are named here, not every busy process: with no cgroup to tell them apart, a
 * browser, a video call and a local model would stand in the report for ever, and nobody would
 * read it when a build does.
 *
 * A build is judged by the CPU it asked for, not by what it got: with five times more work than cores
 * each process gets a fifth, and the build that overloads the Mac would pass under any threshold.
 */
export async function measureBuildsOutsideQueue(input: {
  policy: OutsideQueuePolicy;
  /** The processes that hold a run place now. */
  holders: () => Promise<readonly number[]>;
  signal?: AbortSignal;
  list?: () => Promise<string>;
  wait?: (milliseconds: number) => Promise<void>;
  clock?: () => number;
  /** Runnable threads per core; the machine's own load average unless a test stands in for it. */
  loadPerCpu?: () => number;
}): Promise<OutsideQueueFinding[]> {
  const list = input.list ?? (() => listProcessColumns(PROCESS_COLUMNS, input.signal));
  const clock = input.clock ?? (() => performance.now());
  const queued = new Set<number>();
  const builds = new Map<
    number,
    { command: string; memoryBytes: number; processes: Map<number, [number, string]> }
  >();
  const read = async () => {
    /* The holders after the table: a run admitted between the two reads is then known as one. */
    const rows = processRows(await list());
    addQueued(rows, new Set(await input.holders()), queued);
    return rows;
  };
  let before = await read();
  const started = clock();
  const windowMs = input.policy.windowSeconds * 1000;
  let elapsed = 0;
  while (elapsed < windowMs) {
    await (input.wait ?? Bun.sleep)(Math.min(SAMPLE_INTERVAL_MS, windowMs - elapsed));
    if (input.signal?.aborted) return [];
    const now = await read();
    elapsed = clock() - started;
    const roots = buildRoots(now, queued);
    const memory = new Map<number, number>();
    for (const row of now.values()) {
      if (queued.has(row.pid)) continue;
      const root = nearestAbove(now, row.pid, roots);
      if (root === null) continue;
      const build = builds.get(root) ?? {
        command: now.get(root)?.command ?? row.command,
        memoryBytes: 0,
        processes: new Map(),
      };
      builds.set(root, build);
      const then = before.get(row.pid)?.cpuSeconds ?? 0;
      const [used] = build.processes.get(row.pid) ?? [0];
      build.processes.set(row.pid, [
        used + (row.cpuSeconds >= then ? row.cpuSeconds - then : row.cpuSeconds),
        row.command,
      ]);
      memory.set(root, (memory.get(root) ?? 0) + row.memoryBytes);
    }
    for (const [root, bytes] of memory) {
      const build = builds.get(root);
      if (build) build.memoryBytes = Math.max(build.memoryBytes, bytes);
    }
    before = now;
  }
  const share =
    1 / Math.max(1, (input.loadPerCpu ?? (() => sampleNodeLoad().loadPerCpu))());
  const percent = (seconds: number) => Math.round((seconds / (elapsed / 1000)) * 100);
  const found: OutsideQueueFinding[] = [];
  for (const [pid, build] of builds) {
    if (queued.has(pid)) continue;
    const cpuPercent = percent(
      [...build.processes.values()].reduce((total, [seconds]) => total + seconds, 0),
    );
    const memoryHeavy =
      input.policy.memoryMb !== undefined &&
      build.memoryBytes >= input.policy.memoryMb * 1024 ** 2;
    if (cpuPercent < input.policy.cpuPercent * share && !memoryHeavy) continue;
    found.push({
      cgroup: null,
      build: { pid, command: namedCommand(build.command) },
      cpuPercent,
      memoryBytes: build.memoryBytes,
      processes: [...build.processes]
        .map(([process, [seconds, command]]) => ({
          pid: process,
          cpuPercent: percent(seconds),
          command: namedCommand(command),
        }))
        .sort((left, right) => right.cpuPercent - left.cpuPercent || left.pid - right.pid)
        .slice(0, NAMED_PROCESSES),
    });
  }
  return found.sort((left, right) => right.cpuPercent - left.cpuPercent);
}
