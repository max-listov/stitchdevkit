import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  declaredEnvironment,
  runFiniteCommand,
  signalExitStatus,
} from '../../../src/command.ts';
import { runFolder } from '../../../src/devkit-folders.ts';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { captureGateWorktreeSnapshot } from '../../../src/gate-freshness-snapshot.ts';
import { isFailedExit } from '../../../src/run-failure.ts';
import type { StepOutputObserver } from '../../../src/step-output.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { verifyHeldQueueRun } from '../run/held-queue-run.ts';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';
import { heldNodeRun } from './held-run.ts';
import { environmentRecord } from './run-compiler-places.ts';
import { DEFAULT_NODE_RUN_WAIT_SECONDS } from './run-line.ts';
import { NodeRunInterruptedError, withNodeRunPlace } from './run-place.ts';
import {
  COMMAND_NOT_STARTED_PREFIX,
  RUN_REFUSED_EXIT,
  RUN_RUNTIME_MAX_SECONDS,
} from './script-run.ts';

/*
 * `devkit quality check` as a run of the node. It takes one to three cores for as long as it runs, and it used
 * to start wherever it was called: five checks of one unchanged tree, from two sessions in three minutes, stood
 * beside the suite the line had let through alone.
 *
 * It takes a place of the line, where a check known to be short goes to the short place. Whoever asks while the
 * same tree is being checked gets the answer of that check. An answer is never taken from a check that had ended
 * before the question: nothing is stored to be believed later.
 */

const LABEL = 'quality-check';
/** Where the check started inside the scope leaves its counts for the process that prints them. */
const COUNTS_ENVIRONMENT = 'DEVKIT_QUALITY_CHECK_COUNTS';

const LineSchema = z.strictObject({ to: z.enum(['out', 'err']), text: z.string() });
type Line = z.infer<typeof LineSchema>;

const AnswerSchema = z.strictObject({
  schema: z.literal('quality-check-answer/v1'),
  /** What was checked, before and after the check alike. */
  tree: z.string().min(1),
  finishedAt: z.number(),
  exitCode: z.number().int(),
  lines: z.array(LineSchema),
  counts: z.unknown(),
});
type Answer = z.infer<typeof AnswerSchema>;

export interface QualityCheckRun {
  /** The arguments after `quality check`. */
  readonly args: readonly string[];
  readonly cwd: string;
  readonly project: string | null;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly onStepOutput?: StepOutputObserver;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The check itself, in this process. */
  readonly check: (io: {
    out: (line: string) => void;
    err: (line: string) => void;
    onStepOutput: StepOutputObserver;
  }) => Promise<number>;
  /** What a test replaces: the place of the node, and whether the process stands in one already. */
  readonly deps?: {
    readonly place?: Parameters<typeof withNodeRunPlace>[0]['deps'];
    readonly inside?: () => Promise<boolean>;
  };
}

/** The check was stopped by what `reason` says. */
class StoppedCheckError extends Error {
  constructor(readonly reason: unknown) {
    super('quality-check-stopped');
    this.name = 'StoppedCheckError';
  }
}

/** What the check judges, or `null` where it cannot be told: then no answer is shared. */
async function treeOf(cwd: string): Promise<string | null> {
  try {
    const [{ headCommit, worktreeFingerprint }, index] = await Promise.all([
      captureGateWorktreeSnapshot({ root: cwd }),
      runFiniteCommand({
        argv: ['git', 'ls-files', '--stage', '-z'],
        cwd,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 64 * 1024 * 1024 } },
        timeoutMs: 30_000,
      }),
    ]);
    if (index.exitCode !== 0) return null;
    return canonicalDigest({
      devkit: devkitVersion(),
      headCommit,
      worktreeFingerprint,
      index: Bun.hash(index.stdout).toString(16),
    });
  } catch {
    // tolerates: a folder outside Git, or a file that went away while it was read, is checked without sharing.
    return null;
  }
}

async function readAnswer(file: string): Promise<Answer | null> {
  try {
    return AnswerSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    // tolerates: no answer, or one a killed check left half written, means the tree is checked here.
    return null;
  }
}

/**
 * The check in its place, as a process of its own: its lines pass through as they come, and Ctrl-C stops it. In this
 * process the interrupt would only be noted, on a node whose place opens no scope as well.
 */
async function checkInItsProcess(
  run: QualityCheckRun,
  place: {
    wrapper: readonly string[];
    environment: Readonly<Record<string, string | undefined>>;
    signal: AbortSignal;
  },
  countsFile: string,
  say: (line: Line) => void,
): Promise<number> {
  const [head = process.execPath, ...rest] = [
    ...place.wrapper,
    process.execPath,
    '--no-env-file',
    Bun.resolveSync('../devkit-cli.js', import.meta.dir),
    ...['quality', 'check', ...run.args],
  ];
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const unfinished = { stdout: '', stderr: '' };
  const to = { stdout: 'out', stderr: 'err' } as const;
  const outcome = await runFiniteCommand({
    argv: [head, ...rest],
    cwd: run.cwd,
    environment: declaredEnvironment({
      ...place.environment,
      [COUNTS_ENVIRONMENT]: countsFile,
    }),
    /* Ctrl-C comes through the signal of the place, and a killed parent takes the check with it. */
    descendants: 'terminate-after-leader',
    ownerLoss: 'terminate',
    output: {
      stream: (bytes, channel) => {
        const lines = (
          unfinished[channel] + decoders[channel].decode(bytes, { stream: true })
        ).split('\n');
        unfinished[channel] = lines.pop() ?? '';
        for (const text of lines) say({ to: to[channel], text });
      },
    },
    signal: place.signal,
    stop: { target: 'group', graceMs: 5_000 },
  }).catch((error: unknown) => {
    throw place.signal.aborted ? new StoppedCheckError(place.signal.reason) : error;
  });
  for (const channel of ['stdout', 'stderr'] as const)
    if (unfinished[channel] !== '') say({ to: to[channel], text: unfinished[channel] });
  return outcome.exitCode ?? 1;
}

/** Take a place, check the tree in it, and leave the answer for those who asked meanwhile. */
async function checkInPlace(run: QualityCheckRun, answerFile: string): Promise<number> {
  const lines: Line[] = [];
  const say = (line: Line): void => {
    lines.push(line);
    run[line.to](line.text);
  };
  let counts: unknown;
  let before: string | null = null;
  const here = async (): Promise<number> => {
    before = await treeOf(run.cwd);
    return await run.check({
      out: (text) => say({ to: 'out', text }),
      err: (text) => say({ to: 'err', text }),
      onStepOutput: (output) => {
        counts = output;
      },
    });
  };
  const outcome = await withNodeRunPlace({
    label: LABEL,
    ...(run.project === null ? {} : { projectId: run.project }),
    cwd: run.cwd,
    kind: 'quality',
    argv: ['devkit', 'quality', 'check', ...run.args],
    runtimeMaxSeconds: RUN_RUNTIME_MAX_SECONDS,
    report: run.err,
    failed: isFailedExit,
    inside: here,
    unmanaged: here,
    granted: async ({ wrapper, environment, signal }) => {
      const countsFile = `${answerFile}.counts`;
      await writeFileExactMode(countsFile, 'null', { mode: 0o600 });
      before = await treeOf(run.cwd);
      const exitCode = await checkInItsProcess(
        run,
        { wrapper, environment: environmentRecord(environment), signal },
        countsFile,
        say,
      );
      counts = JSON.parse(await readFile(countsFile, 'utf8')) ?? undefined;
      return exitCode;
    },
    ...(run.deps?.place ? { deps: run.deps.place } : {}),
  });
  if (outcome.status === 'refused') {
    run.err(`${COMMAND_NOT_STARTED_PREFIX}${outcome.message}`);
    return RUN_REFUSED_EXIT;
  }
  if (counts !== undefined) run.onStepOutput?.(counts);
  /*
   * An edit during the check may have been read or not, so its answer is for the one who ran it. A check that was
   * killed counted nothing, and what it had printed by then is no answer either.
   */
  if (before !== null && counts !== undefined && before === (await treeOf(run.cwd))) {
    const answer: Answer = {
      schema: 'quality-check-answer/v1',
      tree: before,
      finishedAt: Date.now(),
      exitCode: outcome.value,
      lines,
      counts,
    };
    await writeFileExactMode(answerFile, JSON.stringify(answer), { mode: 0o600 });
  }
  return outcome.value;
}

/** Inside a run the check has its place already and waits for nobody: the one it would wait for may stand behind this run. */
async function checkInsideRun(run: QualityCheckRun): Promise<number> {
  const countsFile = run.environment[COUNTS_ENVIRONMENT];
  let counts: unknown = null;
  const exitCode = await run.check({
    out: run.out,
    err: run.err,
    onStepOutput: (output) => {
      counts = output;
      run.onStepOutput?.(output);
    },
  });
  if (countsFile)
    await writeFileExactMode(countsFile, JSON.stringify(counts), { mode: 0o600 });
  return exitCode;
}

async function askForCheck(run: QualityCheckRun): Promise<number> {
  const inside =
    run.deps?.inside ??
    (async () => heldNodeRun() !== null || (await verifyHeldQueueRun()) !== null);
  if (await inside()) return await checkInsideRun(run);
  const askedAt = Date.now();
  const folder = path.join(runFolder('cache', run.environment), 'quality-check');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, canonicalDigest([run.cwd, ...run.args]));
  const answerFile = `${file}.json`;
  const lockFile = `${file}.lock`;
  let entered = false;
  try {
    return await withKernelFileLock(
      lockFile,
      () => {
        entered = true;
        return checkInPlace(run, answerFile);
      },
      undefined,
      0,
    );
  } catch (error) {
    if (entered || !(error instanceof KernelFileLockTimeoutError)) throw error;
    run.err(
      `→ this tree is being checked already${error.holder === null ? '' : `, by PID ${error.holder.pid}`}: its answer is taken when it ends`,
    );
  }
  return await withKernelFileLock(
    lockFile,
    async () => {
      const answer = await readAnswer(answerFile);
      if (
        answer === null ||
        answer.finishedAt < askedAt ||
        answer.tree !== (await treeOf(run.cwd))
      ) {
        run.err(
          '→ that check left no answer for the tree as it is now: it is checked here',
        );
        return await checkInPlace(run, answerFile);
      }
      for (const { to, text } of answer.lines) run[to](text);
      run.onStepOutput?.(answer.counts);
      return answer.exitCode;
    },
    undefined,
    DEFAULT_NODE_RUN_WAIT_SECONDS * 1_000,
  );
}

/** `devkit quality check`: the exit code of the check, whoever ran it. */
export async function runQualityCheck(run: QualityCheckRun): Promise<number> {
  try {
    return await askForCheck(run);
  } catch (error) {
    /* A check somebody stopped found nothing: it ends as a shell reports the signal, and not as a red one. */
    const reason = error instanceof StoppedCheckError ? error.reason : error;
    if (reason instanceof TerminalCommandSignal) return signalExitStatus(reason.signal);
    if (!(reason instanceof NodeRunInterruptedError)) throw error;
    run.err('interrupted: the tree was not checked to the end');
    return signalExitStatus('SIGINT');
  }
}
