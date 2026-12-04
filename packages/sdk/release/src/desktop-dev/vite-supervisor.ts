import { type ChildProcess, spawn } from 'node:child_process';
import { rmSync, statSync } from 'node:fs';
import { loadavg } from 'node:os';
import path from 'node:path';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  ambientEnvironmentWithoutInspector,
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { orNullWhenAbsentSync, readdirOrEmptySync } from '../../../src/fs-presence.ts';
import { DesktopDevError } from './errors.ts';
import type { DevEventJournal, DevFact } from './events.ts';
import { onDesktopDevLeaderExit, processGone } from './leader.ts';
import {
  httpPageWalkPorts,
  type ModuleImportCache,
  type PageWalk,
  type PageWalkPorts,
  walkPage,
} from './vite-graph.ts';
import {
  createTreeCpuShareMeter,
  descendantsOfAll,
  frozenTree,
  httpAnswers,
  readProcessTreeCpu,
  signalProcessList,
} from './vite-probe.ts';
import {
  type ViteRestartVerdict,
  type ViteWatchLimits,
  watchVite,
} from './vite-watch.ts';

const LINEAGE = 'dev:vite';
const STOP_GRACE_MS = 5_000;
const SAMPLE_TIMEOUT_MS = 60_000;
const LSOF_TIMEOUT_MS = 5_000;
const CAPTURE_RETENTION_MS = 21 * 24 * 60 * 60 * 1_000;
const CAPTURE_PREFIX = 'vite-wedge-';

async function signalTree(
  leader: number,
  known: readonly number[],
  signal: 'SIGTERM' | 'SIGKILL',
  env?: Readonly<Record<string, string | undefined>>,
): Promise<number[]> {
  const tree = await frozenTree(leader, known, {
    descendantsOf: (pids) => descendantsOfAll(pids, env),
    signal: signalProcessList,
  });
  try {
    signalProcessList(tree, signal);
  } catch (error) {
    for (const pid of tree) {
      try {
        signalProcessList([pid], 'SIGCONT');
      } catch {
        // tolerates: continue thawing remaining stopped PIDs while preserving the original signal error.
      }
    }
    throw error;
  }
  signalProcessList(tree, 'SIGCONT');
  return tree;
}

async function listenerOfUrl(
  url: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<number | null> {
  const port = new URL(url).port;
  if (!port) return null;
  const outcome = await runFiniteCommand({
    argv: ['lsof', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: LSOF_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0 && outcome.stdout.byteLength === 0) return null;
  const first = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }).split(
    '\n',
  )[0];
  const pid = Number(first);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function pruneStackCaptures(dir: string, nowMs: number): void {
  for (const name of readdirOrEmptySync(dir)) {
    if (!name.startsWith(CAPTURE_PREFIX) || !name.endsWith('.txt')) continue;
    const file = path.join(dir, name);
    const metadata = orNullWhenAbsentSync(() => statSync(file));
    if (metadata !== null && nowMs - metadata.mtimeMs > CAPTURE_RETENTION_MS) {
      rmSync(file, { force: true });
    }
  }
}

async function defaultCaptureStack(
  pid: number,
  dir: string,
  seconds: number,
  env?: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<string> {
  await mkdirExactMode(dir, { mode: 0o700, recursive: true });
  pruneStackCaptures(dir, Date.now());
  const name = `${CAPTURE_PREFIX}${new Date().toISOString().replaceAll(':', '-')}.txt`;
  try {
    const outcome = await runFiniteCommand({
      argv: ['sample', String(pid), String(seconds), '-file', path.join(dir, name)],
      environment: ambientEnvironmentWithoutInspector({}, env),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 256 * 1024 } },
      timeoutMs: SAMPLE_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    if (outcome.exitCode === 0) return `sample ${name}`;
    const stderr = commandText(outcome, 'stderr', {
      trim: true,
      invalid: 'replace',
    }).slice(-100);
    return `sample failed: exit ${outcome.exitCode ?? outcome.signal}${stderr ? ` ${stderr}` : ''}`;
  } catch (error) {
    return `sample unavailable: ${error instanceof Error ? error.name : String(error)}`;
  }
}

function describePreBundleWritten(root: string): string {
  const metadataPath = path.join(root, 'node_modules/.vite/deps/_metadata.json');
  const metadata = orNullWhenAbsentSync(() => statSync(metadataPath));
  return metadata === null
    ? 'pre-bundle metadata absent'
    : `pre-bundle written ${metadata.mtime.toISOString()}`;
}

interface Generation {
  readonly child: ChildProcess;
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: string | null;
  }>;
  isExited(): boolean;
  stopping: Promise<void> | null;
}

async function stopGeneration(
  generation: Generation,
  log: (message: string) => void,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  if (generation.stopping !== null) return generation.stopping;
  const run = (async () => {
    const leader = generation.child.pid;
    if (leader === undefined || generation.isExited()) {
      await generation.exited;
      return;
    }
    const tree = await signalTree(leader, [], 'SIGTERM', env);
    const deadline = performance.now() + STOP_GRACE_MS;
    while (performance.now() < deadline) {
      const statuses = await Promise.all(tree.map((pid) => processGone(pid, { env })));
      if (statuses.every(Boolean)) break;
      await sleepAbortable(100);
    }
    const remaining: number[] = [];
    for (const pid of tree) {
      if (!(await processGone(pid, { env }))) remaining.push(pid);
    }
    if (remaining.length > 0) {
      log(
        `vite pids ${remaining.join(', ')} ignored TERM for ${STOP_GRACE_MS / 1_000} s — sending KILL`,
      );
      await signalTree(leader, remaining, 'SIGKILL', env);
    }
    await generation.exited;
  })();
  generation.stopping = run;
  return run;
}

export interface ViteSupervisorOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly url: string;
  readonly limits: ViteWatchLimits;
  readonly journal: DevEventJournal;
  readonly captureDir: string;
  readonly sampleSeconds: number;
  readonly gate: () => string | null | Promise<string | null>;
  readonly releaseGate: () => void | Promise<void>;
  readonly log: (message: string) => void;
  readonly walkPorts?: PageWalkPorts;
  readonly captureStack?: (pid: number, dir: string, seconds: number) => Promise<string>;
}

export interface ViteSupervisor {
  readonly done: Promise<number>;
  stop(): Promise<void>;
}

/**
 * Supervise a Vite dev server child process: monitor silence (from first unanswered probe, gated
 * by cumulative process-tree CPU share) and static module graph health (`outdated`,
 * `stale-resolution`, `stale-module`), restarting only the Vite generation through the restart gate
 * while clearing module caches and CPU high-water maps on every replacement.
 */
export function startViteSupervisor(options: ViteSupervisorOptions): ViteSupervisor {
  const { log, journal } = options;
  const [program, ...args] = options.command;
  if (!program) {
    throw new DesktopDevError('DEV_VITE_COMMAND_EMPTY', 'Vite command must not be empty');
  }
  const executable: string = program;

  const abort = new AbortController();
  const { promise: done, resolve: resolveDone } = Promise.withResolvers<number>();
  let replacing: Generation | null = null;
  let activeReplace: Promise<boolean> | null = null;
  let stopPromise: Promise<void> | null = null;
  let watchPromise: Promise<void> = Promise.resolve();
  let restarts = 0;
  let generationStartedAt = new Date();
  const imports: ModuleImportCache = new Map();
  const walkPorts = options.walkPorts ?? httpPageWalkPorts(options.limits.probeTimeoutMs);
  const captureStack =
    options.captureStack ??
    ((pid, dir, seconds) =>
      defaultCaptureStack(pid, dir, seconds, options.env, abort.signal));

  function record(fact: DevFact): void {
    try {
      journal.record(fact);
    } catch (error) {
      log(`event journal write failed: ${String(error)}`);
    }
  }

  function spawnEnv(): Record<string, string> {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...options.env,
      ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    })) {
      if (value !== undefined) clean[key] = value;
    }
    return clean;
  }

  function launch(): Generation {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: spawnEnv(),
      stdio: 'inherit',
    });
    let settled = false;
    const exited = new Promise<{
      readonly code: number | null;
      readonly signal: string | null;
    }>((resolve) => {
      onDesktopDevLeaderExit(
        child,
        async (code, signal) => {
          settled = true;
          resolve({ code, signal });
        },
        {
          gone: (pid) => processGone(pid, { env: options.env }),
        },
      );
    });
    const generation: Generation = {
      child,
      exited,
      isExited: () => settled,
      stopping: null,
    };
    void exited.then(({ code, signal }) => {
      if (replacing === generation || abort.signal.aborted) return;
      log(
        `vite pid=${child.pid} exited code=${code} signal=${signal}; the supervision exits`,
      );
      abort.abort();
      void watchPromise.finally(() => {
        resolveDone(code ?? 1);
      });
    });
    log(`vite started pid=${child.pid} url=${options.url}`);
    generationStartedAt = new Date();
    return generation;
  }

  let current = launch();
  const cpuMeter = createTreeCpuShareMeter(
    () => {
      const rootPid = current.child.pid;
      return rootPid === undefined
        ? Promise.resolve(null)
        : readProcessTreeCpu(rootPid, options.env);
    },
    () => performance.now(),
  );

  record({
    type: 'service_started',
    lineageId: LINEAGE,
    attemptId: `supervisor-${process.pid}`,
    attemptOrdinal: 0,
    recovery: 'none',
    stage: 'dev_server',
    code: 'DEV_VITE_STARTED',
    metrics: { silenceLimitMs: options.limits.silenceLimitMs },
  });

  async function replace(): Promise<boolean> {
    if (abort.signal.aborted) return false;
    const run = (async (): Promise<boolean> => {
      const old = current;
      replacing = old;
      try {
        await stopGeneration(old, log, options.env);
        if (abort.signal.aborted) return false;
        imports.clear();
        cpuMeter.reset();
        restarts += 1;
        current = launch();
        return true;
      } finally {
        replacing = null;
      }
    })();
    activeReplace = run;
    try {
      return await run;
    } finally {
      if (activeReplace === run) activeReplace = null;
    }
  }

  async function restartSilent(
    verdict: Extract<ViteRestartVerdict, { readonly cause: 'silent' }>,
  ): Promise<void> {
    const pid = (await listenerOfUrl(options.url, options.env)) ?? current.child.pid ?? 0;
    const load1 = loadavg()[0] ?? 0;
    const shareText =
      verdict.cpuShare === null ? '?' : `${Math.round(verdict.cpuShare * 100)}%`;
    log(
      `vite pid=${pid} silent for ${Math.round(verdict.silentMs / 1_000)} s (${verdict.unansweredProbes} probes, ` +
        `limit ${verdict.limitMs / 1_000} s, treeCpu ${shareText}, load ${load1.toFixed(0)}); restarting vite only`,
    );
    const stack =
      pid > 0
        ? await captureStack(pid, options.captureDir, options.sampleSeconds)
        : 'sample skipped: no live pid';
    log(stack);
    if (!(await replace())) return;
    record({
      type: 'stage_failed',
      lineageId: LINEAGE,
      attemptId: `restart-${restarts}`,
      attemptOrdinal: restarts,
      recovery: 'retried',
      stage: 'dev_server',
      code: 'DEV_VITE_SILENT',
      reason: stack,
      metrics: {
        silentMs: verdict.silentMs,
        unansweredProbes: verdict.unansweredProbes,
        limitMs: verdict.limitMs,
        load1,
        ...(verdict.cpuShare === null ? {} : { cpuShare: verdict.cpuShare }),
      },
    });
  }

  async function restartBrokenPage(
    verdict: Extract<ViteRestartVerdict, { readonly cause: 'broken-page' }>,
  ): Promise<void> {
    const shown = verdict.failures
      .slice(0, 5)
      .map((failure) => `${failure.kind}: ${failure.answer} ${failure.path}`);
    const hasOutdated = verdict.failures.some((failure) => failure.kind === 'outdated');
    const reason = [
      ...shown,
      ...(hasOutdated
        ? [
            `${describePreBundleWritten(options.cwd)}, vite started ${generationStartedAt.toISOString()}`,
          ]
        : []),
    ].join('; ');
    log(
      `the page cannot load ${verdict.failures.length} of ${verdict.modules} modules for ${Math.round(verdict.brokenMs / 1_000)} s ` +
        `(${reason}); restarting vite only`,
    );
    if (!(await replace())) return;
    record({
      type: 'stage_failed',
      lineageId: LINEAGE,
      attemptId: `restart-${restarts}`,
      attemptOrdinal: restarts,
      recovery: 'retried',
      stage: 'dev_server',
      code: 'DEV_VITE_PAGE_BROKEN',
      reason,
      metrics: {
        brokenMs: verdict.brokenMs,
        modules: verdict.modules,
        failures: verdict.failures.length,
        outdated: verdict.failures.filter((failure) => failure.kind === 'outdated')
          .length,
        staleResolution: verdict.failures.filter(
          (failure) => failure.kind === 'stale-resolution',
        ).length,
        staleModule: verdict.failures.filter((failure) => failure.kind === 'stale-module')
          .length,
      },
    });
  }

  watchPromise = watchVite(
    {
      now: () => performance.now(),
      sleep: (ms) => sleepAbortable(ms, abort.signal),
      probe: (timeoutMs) => httpAnswers(options.url, timeoutMs, { signal: abort.signal }),
      cpuShare: () => cpuMeter.sample(),
      walk: () =>
        walkPage(options.url, options.cwd, walkPorts, imports).catch(
          (error: unknown): PageWalk => {
            log(`the walk of the page failed: ${String(error)}`);
            return { complete: false, modules: 0, unanswered: 'the walk failed' };
          },
        ),
      gate: options.gate,
      releaseGate: options.releaseGate,
      restart: (verdict) =>
        verdict.cause === 'silent' ? restartSilent(verdict) : restartBrokenPage(verdict),
      log,
    },
    options.limits,
    abort.signal,
  ).catch(async (error: unknown) => {
    if (abort.signal.aborted) {
      if (!(error instanceof Error && error.name === 'AbortError')) {
        log(`watch cleanup failed: ${String(error)}`);
      }
      return;
    }
    log(`watch failed: ${String(error)}`);
    abort.abort();
    try {
      if (activeReplace !== null) {
        // tolerates: an in-flight generation swap already stops the prior child and exits cleanly on abort.
        await activeReplace.catch(() => false);
      }
      await stopGeneration(current, log, options.env);
    } catch (stopError) {
      log(`vite shutdown after watch failure failed: ${String(stopError)}`);
    } finally {
      resolveDone(1);
    }
  });

  return {
    done,
    stop(): Promise<void> {
      if (stopPromise === null) {
        stopPromise = (async () => {
          abort.abort();
          try {
            if (activeReplace !== null) {
              // tolerates: an in-flight generation swap already stops the prior child and exits cleanly on abort.
              await activeReplace.catch(() => false);
            }
            await stopGeneration(current, log, options.env);
          } finally {
            await watchPromise;
            resolveDone(0);
          }
        })();
      }
      return stopPromise;
    },
  };
}
