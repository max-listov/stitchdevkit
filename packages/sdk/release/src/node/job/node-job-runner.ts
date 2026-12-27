import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  runFiniteCommand,
} from '../../../../src/command.ts';
import { overranCommandBound } from '../../../../src/command-error.ts';
import { measureAvailableMemory } from '../../system/cgroup-memory.ts';
import type { NodeJobRunner } from './node-job.ts';
import type { DeclaredNodeJob } from './node-job-contract.ts';

/**
 * Running a declared job on this machine, with the two bounds the declaration gave.
 *
 * `timeoutMs` is enforced here and is real: the process group is signalled and the
 * job ends with the timeout as its reason. `reserveMemoryMb` is checked before the
 * start and is NOT a cap — the honest distinction, written where the code is,
 * because a number that reads like a cap and is not one is worse than no number.
 *
 * Output goes to a file beside the record rather than into the record. A job that
 * writes for four hours cannot live in a JSON field, and buffering it would make the
 * node's memory a function of how talkative the work is. Reading that file back is
 * NOT offered yet, and that is stated rather than implied: the file exists, an
 * operator can open it, and no endpoint serves it.
 */
export function createNodeJobRunner(input: {
  stateRoot: string;
  /** Where the process is spawned. Declared, never taken from a caller. */
  cwd?: string;
  measureAvailable?: () => Promise<number>;
  stopGraceMs?: number;
}): NodeJobRunner {
  const root = path.join(path.resolve(input.stateRoot), 'runtime-owner', 'jobs', 'logs');
  const available = input.measureAvailable ?? measureAvailableMemory;
  return {
    async admit({
      limits,
    }: {
      limits: DeclaredNodeJob['limits'];
    }): Promise<{ status: 'admitted' } | { status: 'refused'; reason: string }> {
      const free = await available();
      const required = limits.reserveMemoryMb * 1024 * 1024;
      return free >= required
        ? { status: 'admitted' }
        : {
            status: 'refused',
            reason: `this job reserves ${limits.reserveMemoryMb} MiB and the machine can spare ${Math.floor(free / (1024 * 1024))} MiB; it is refused before it starts rather than stopped in the middle`,
          };
    },
    async run({ jobId, command, argv, limits, signal }) {
      signal.throwIfAborted();
      await mkdir(root, { recursive: true });
      const log = await open(path.join(root, `${jobId}.log`), 'a', 0o640);
      try {
        /*
         * Two ways a job is stopped and both are named. The deadline is the declaration's
         * own bound; the signal is a cancellation somebody asked for. Either stops the whole
         * group (TERM, then KILL after the grace) and neither is allowed to report the
         * other's reason: a job killed on request must not read as one that ran too long.
         * The signal that ended the leader is the one the stop settled it with.
         */
        const stoppedLeaders: { signal: string | null }[] = [];
        try {
          const outcome = await runFiniteCommand({
            argv: [command, ...argv],
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            environment: ambientEnvironmentWithoutInspector(),
            // A job is its leader's work: what it leaves running is stopped with it.
            descendants: 'terminate-after-leader',
            output: { stream: (bytes) => log.appendFile(bytes) },
            timeoutMs: limits.timeoutMs,
            signal,
            stop: {
              target: 'group',
              signal: 'SIGTERM',
              graceMs: input.stopGraceMs ?? 1000,
            },
            onLeaderSettled: (event) => {
              if (event.kind === 'stopped') stoppedLeaders.push({ signal: event.signal });
            },
          });
          return {
            exitCode: outcome.exitCode,
            signal: outcome.signal,
            reason:
              outcome.exitCode === 0
                ? null
                : `this job exited with status ${outcome.exitCode}`,
          };
        } catch (error) {
          const reason = overranCommandBound(error, 'timeout')
            ? `this job passed the ${limits.timeoutMs} ms its declaration allows and was stopped`
            : signal.aborted
              ? 'this job was cancelled'
              : null;
          // Anything else, or a stop whose leader exit was never observed, is not a status.
          const [leader] = stoppedLeaders;
          if (reason === null || !leader) throw error;
          return { exitCode: null, signal: leader.signal, reason };
        }
      } finally {
        await log.close();
      }
    },
  };
}
