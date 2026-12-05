import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  runFiniteCommand,
  signalExitStatus,
} from './command.ts';
import { TerminalCommandSignal } from './terminal-command.ts';

/** Environment variable naming the active concurrency of a parallel wave. */
export const WAVE_CONCURRENCY_ENV = 'DEVKIT_WAVE_CONCURRENCY';

type OutputChannel = 'stdout' | 'stderr';
type StepOutcome = 'passed' | 'failed' | 'skipped';
type WriteOutput = (channel: OutputChannel, text: string) => void;
type WaveOrderable = { readonly name: string; readonly wave?: number };

const WAVE_STOP_GRACE_MS = 5_000;
const WAVE_DRAIN_TIMEOUT_MS = 5_000;
const MAX_INCOMPLETE_LINE_BYTES = 64 * 1024;
const DEFAULT_MAX_CONCURRENCY = 32;
const WAVE_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const STREAM_CHANNELS: readonly OutputChannel[] = ['stdout', 'stderr'];

export interface WaveStepSpec {
  readonly name: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd?: string;
  readonly environment: CommandEnvironment;
  readonly wave?: number;
  readonly skip?: boolean;
}
export interface WaveStepFailure {
  readonly name: string;
  readonly exitCode: number;
}
export type WaveRunResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly firstFailure: WaveStepFailure;
      readonly failedSteps: readonly WaveStepFailure[];
    };
export interface RunParallelWavesInput {
  readonly steps: readonly WaveStepSpec[];
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly runSingleStep: (step: WaveStepSpec, signal?: AbortSignal) => Promise<number>;
  readonly executeParallelStep?: (
    step: WaveStepSpec,
    environment: CommandEnvironment,
    signal: AbortSignal,
  ) => Promise<number>;
  readonly writeOutput?: WriteOutput;
  readonly onStepStart?: (step: WaveStepSpec) => Promise<void> | void;
  readonly onStepFinish?: (
    step: WaveStepSpec,
    outcome: StepOutcome,
  ) => Promise<void> | void;
  readonly onWaveComplete?: (info: {
    readonly wave: number;
    readonly executedSteps: readonly WaveStepSpec[];
    readonly failedSteps: readonly WaveStepFailure[];
  }) => Promise<void> | void;
}

/** Normalize step waves to contiguous `1..W` ascending while preserving declaration order. */
export function normalizeWaveSteps<T extends WaveOrderable>(
  steps: readonly T[],
): Array<{ readonly step: T; readonly index: number; readonly wave: number }> {
  const raw = steps.map((step, index) => step.wave ?? index + 1);
  const rank = new Map([...new Set(raw)].sort((a, b) => a - b).map((v, i) => [v, i + 1]));
  return steps
    .map((step, index) => ({ step, index, wave: rank.get(raw[index] ?? 1) ?? 1 }))
    .sort((a, b) => a.wave - b.wave || a.index - b.index);
}

const abortReasonOf = (signal: AbortSignal): unknown =>
  signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
function withWaveConcurrency(env: CommandEnvironment, n: number): CommandEnvironment {
  const extra = { [WAVE_CONCURRENCY_ENV]: String(n) };
  return env === 'ambient'
    ? ambientEnvironmentWithoutInspector(extra)
    : { declared: { ...env.declared, ...extra } };
}

function splitAtByteCap(text: string, maxBytes: number): [string, string] {
  let bytes = 0;
  let index = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes && index > 0) break;
    bytes += size;
    index += ch.length;
  }
  return [text.slice(0, index), text.slice(index)];
}

async function runParallelChild(
  step: WaveStepSpec,
  environment: CommandEnvironment,
  signal: AbortSignal,
  writeOutput: WriteOutput,
): Promise<{ readonly exitCode: number; readonly terminatedBySignal: boolean }> {
  const prefix = `[${step.name}] `;
  const chs = {
    stdout: { dec: new TextDecoder('utf-8', { fatal: false }), buf: '' },
    stderr: { dec: new TextDecoder('utf-8', { fatal: false }), buf: '' },
  };
  const emit = (ch: OutputChannel, line: string) =>
    writeOutput(ch, `${prefix}${line.endsWith('\r') ? line.slice(0, -1) : line}\n`);
  const drain = (ch: OutputChannel, final: boolean) => {
    const s = chs[ch];
    const parts = s.buf.split('\n');
    s.buf = parts.pop() ?? '';
    for (const part of parts) emit(ch, part);
    while (Buffer.byteLength(s.buf, 'utf8') >= MAX_INCOMPLETE_LINE_BYTES) {
      const [head, tail] = splitAtByteCap(s.buf, MAX_INCOMPLETE_LINE_BYTES);
      writeOutput(ch, `${prefix}${head}\n`);
      s.buf = tail;
    }
    if (final && s.buf.length > 0) {
      emit(ch, s.buf);
      s.buf = '';
    }
  };
  try {
    const outcome = await runFiniteCommand({
      argv: step.argv,
      ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
      environment,
      group: 'own',
      descendants: 'terminate-after-leader',
      stop: { target: 'group', graceMs: WAVE_STOP_GRACE_MS },
      drainTimeoutMs: WAVE_DRAIN_TIMEOUT_MS,
      signal,
      output: {
        stream: (bytes, ch) => {
          chs[ch].buf += chs[ch].dec.decode(bytes, { stream: true });
          drain(ch, false);
        },
      },
    });
    return outcome.exitCode !== null
      ? { exitCode: outcome.exitCode, terminatedBySignal: false }
      : { exitCode: signalExitStatus(outcome.signal), terminatedBySignal: true };
  } finally {
    for (const ch of STREAM_CHANNELS) {
      chs[ch].buf += chs[ch].dec.decode();
      drain(ch, true);
    }
  }
}

async function runConcurrentWave(
  wave: number,
  stepsToRun: readonly WaveStepSpec[],
  concurrency: number,
  input: RunParallelWavesInput,
): Promise<WaveRunResult> {
  const extAbort = new AbortController();
  const ffAbort = new AbortController();
  const ffReason = Object.assign(new Error('wave-sibling-cancelled'), {
    name: 'AbortError',
  });
  const onExt = () => {
    if (!extAbort.signal.aborted && input.signal)
      extAbort.abort(abortReasonOf(input.signal));
  };
  const onSig = (sig: NodeJS.Signals) => {
    if (!extAbort.signal.aborted) extAbort.abort(new TerminalCommandSignal(sig));
  };
  input.signal?.addEventListener('abort', onExt, { once: true });
  if (input.signal?.aborted) onExt();
  for (const sig of WAVE_SIGNALS) process.on(sig, onSig);

  const stepSignal = AbortSignal.any([extAbort.signal, ffAbort.signal]);
  const writeOutput: WriteOutput =
    input.writeOutput ??
    ((ch, text) => (ch === 'stdout' ? process.stdout : process.stderr).write(text));
  const failures = new Map<number, WaveStepFailure>();
  const errors = new Map<number, unknown>();
  let nextIndex = 0;
  const abortSiblings = () => {
    if (!ffAbort.signal.aborted) ffAbort.abort(ffReason);
  };

  const runOne = async (idx: number, step: WaveStepSpec): Promise<boolean> => {
    let started = false;
    let outcome: StepOutcome = 'failed';
    try {
      await input.onStepStart?.(step);
      started = true;
      if (extAbort.signal.aborted) return false;
      if (ffAbort.signal.aborted) {
        outcome = 'skipped';
        return false;
      }
      const env = withWaveConcurrency(step.environment, concurrency);
      const custom = input.executeParallelStep;
      const res = custom
        ? { exitCode: await custom(step, env, stepSignal), terminatedBySignal: false }
        : await runParallelChild(step, env, stepSignal, writeOutput);
      if (extAbort.signal.aborted) {
        outcome = res.exitCode === 0 ? 'passed' : 'failed';
        return false;
      }
      if (res.terminatedBySignal && ffAbort.signal.aborted) {
        outcome = 'skipped';
        return false;
      }
      if (res.exitCode !== 0) {
        failures.set(idx, { name: step.name, exitCode: res.exitCode });
        abortSiblings();
        return false;
      }
      outcome = 'passed';
      return true;
    } catch (error) {
      const sibling =
        !extAbort.signal.aborted &&
        ffAbort.signal.aborted &&
        (error === ffReason || (error instanceof Error && error.name === 'AbortError'));
      if (sibling) outcome = 'skipped';
      else if (!extAbort.signal.aborted) {
        errors.set(idx, error);
        abortSiblings();
      }
      return false;
    } finally {
      if (started) await input.onStepFinish?.(step, outcome);
    }
  };

  let settledWorkers: PromiseSettledResult<void>[] = [];
  try {
    settledWorkers = await Promise.allSettled(
      Array.from({ length: concurrency }, async () => {
        while (!extAbort.signal.aborted && !ffAbort.signal.aborted) {
          const idx = nextIndex++;
          const step = stepsToRun[idx];
          if (step === undefined || !(await runOne(idx, step))) return;
        }
      }),
    );
  } finally {
    for (const sig of WAVE_SIGNALS) process.off(sig, onSig);
    input.signal?.removeEventListener('abort', onExt);
  }

  if (extAbort.signal.aborted) throw abortReasonOf(extAbort.signal);
  const workerRejection = settledWorkers.find(
    (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
  );
  if (workerRejection !== undefined) throw workerRejection.reason;
  const ordFail = [...failures.entries()].sort(([a], [b]) => a - b);
  const ordErr = [...errors.entries()].sort(([a], [b]) => a - b);
  if (ordErr[0] && (!ordFail[0] || ordErr[0][0] < ordFail[0][0])) throw ordErr[0][1];
  const failedSteps = ordFail.map(([, failure]) => failure);
  await input.onWaveComplete?.({ wave, executedSteps: stepsToRun, failedSteps });
  return failedSteps[0]
    ? { ok: false, firstFailure: failedSteps[0], failedSteps }
    : { ok: true };
}

/** Execute normalized step waves with bounded per-wave concurrency and fail-fast teardown. */
export async function runParallelWaves(
  input: RunParallelWavesInput,
): Promise<WaveRunResult> {
  const grouped = new Map<number, WaveStepSpec[]>();
  for (const { step, wave } of normalizeWaveSteps(input.steps)) {
    const bucket = grouped.get(wave) ?? [];
    bucket.push(step);
    grouped.set(wave, bucket);
  }
  const maxConcurrency = input.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  for (const [wave, waveSteps] of grouped) {
    if (input.signal?.aborted) throw abortReasonOf(input.signal);
    for (const step of waveSteps)
      if (step.skip) await input.onStepFinish?.(step, 'skipped');
    const stepsToRun = waveSteps.filter((step) => !step.skip);
    if (stepsToRun.length === 0) {
      await input.onWaveComplete?.({ wave, executedSteps: [], failedSteps: [] });
      continue;
    }
    const concurrency = Math.min(stepsToRun.length, maxConcurrency);
    if (concurrency > 1) {
      const result = await runConcurrentWave(wave, stepsToRun, concurrency, input);
      if (!result.ok) return result;
      continue;
    }
    for (const step of stepsToRun) {
      if (input.signal?.aborted) throw abortReasonOf(input.signal);
      await input.onStepStart?.(step);
      let exitCode: number;
      try {
        exitCode = await input.runSingleStep(step, input.signal);
      } catch (error) {
        await input.onStepFinish?.(step, 'failed');
        throw error;
      }
      const failedSteps = exitCode === 0 ? [] : [{ name: step.name, exitCode }];
      await input.onStepFinish?.(step, exitCode === 0 ? 'passed' : 'failed');
      await input.onWaveComplete?.({ wave, executedSteps: [step], failedSteps });
      if (failedSteps[0]) return { ok: false, firstFailure: failedSteps[0], failedSteps };
    }
  }
  return { ok: true };
}
