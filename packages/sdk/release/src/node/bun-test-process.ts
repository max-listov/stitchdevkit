import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { parseBunTestSummary } from '../foreign-text/bun-test.ts';
import {
  createShardLineBuffer,
  createStderrTail,
  type ShardLineBuffer,
  type ShardResult,
} from './bun-test-shard-results.ts';

const [STOP_GRACE_MS, DRAIN_MS] = [5_000, 5_000];

/** One `bun test` process of a sharded run. */
interface TestProcess {
  readonly name: string;
  readonly argv: readonly [string, ...string[]];
  /** The temporary directory of this process alone. */
  readonly temporary: string;
  readonly timingsFile?: string | null;
  /** Where the buffers of a process with others beside it are kept, to be flushed when all are done. */
  readonly lineBuffers?: ShardLineBuffer[] | null;
  readonly onStarted?: (pid: number) => void;
  readonly onEnded?: () => void;
}

/**
 * What starts the `bun test` processes of one sharded run: each in its own group, all stopped by
 * one signal, and ended by the kernel's word when this process is killed.
 */
export function testProcessRunner(run: {
  cwd: string;
  environment: CommandEnvironment;
  places: Record<string, string>;
  signal: AbortSignal;
  writeOut: (bytes: Uint8Array) => void;
  writeErr: (bytes: Uint8Array) => void;
}): (process: TestProcess) => Promise<ShardResult> {
  return async ({ name, argv, temporary, timingsFile, lineBuffers, ...on }) => {
    const own = { TMPDIR: temporary, TEMP: temporary, TMP: temporary, ...run.places };
    const environment =
      run.environment === 'ambient'
        ? ambientEnvironmentWithoutInspector(own)
        : declaredEnvironment({ ...run.environment.declared, ...own });
    const tail = createStderrTail();
    const writer = (write: (bytes: Uint8Array) => void) => {
      if (!lineBuffers) return write;
      const buffer = createShardLineBuffer(write);
      lineBuffers.push(buffer);
      return buffer.push;
    };
    const [writeOut, writeErr] = [writer(run.writeOut), writer(run.writeErr)];
    const startedAt = performance.now();
    const outcome = await runFiniteCommand({
      argv,
      cwd: run.cwd,
      environment,
      group: 'own',
      descendants: 'terminate-after-leader',
      ownerLoss: 'terminate',
      stop: { target: 'group', graceMs: STOP_GRACE_MS },
      drainTimeoutMs: DRAIN_MS,
      signal: run.signal,
      onLeaderStarted: ({ commandPid }) => on.onStarted?.(commandPid),
      output: {
        stream: (bytes, channel) => {
          if (channel === 'stderr') tail.push(bytes);
          (channel === 'stdout' ? writeOut : writeErr)(bytes);
        },
      },
    });
    on.onEnded?.();
    const captured = tail.finish();
    return {
      name,
      durationMs: performance.now() - startedAt,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timingsFile: timingsFile ?? null,
      summary: parseBunTestSummary(captured),
      captured,
    };
  };
}
