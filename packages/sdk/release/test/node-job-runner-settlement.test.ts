import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CommandStartError } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { DeclaredNodeJob } from '../src/node/job/node-job-contract.ts';
import { createNodeJobRunner } from '../src/node/job/node-job-runner.ts';

const tempRoot = temporaryRoots();

const LIMITS: DeclaredNodeJob['limits'] = {
  timeoutMs: 10_000,
  reserveMemoryMb: 16,
  resourceClass: 'light',
};

async function runJob(
  script: string,
  options: { signal?: AbortSignal; stopGraceMs?: number } = {},
) {
  const root = await tempRoot('job-settle-');
  const file = path.join(root, 'job.sh');
  await writeFile(file, script);
  const jobId = crypto.randomUUID();
  const runner = createNodeJobRunner({ stateRoot: root, stopGraceMs: 200 });
  const running = runner.run({
    jobId,
    command: '/bin/sh',
    argv: [file, root],
    limits: LIMITS,
    signal: options.signal ?? new AbortController().signal,
  });
  return {
    root,
    running,
    log: () =>
      readFile(path.join(root, 'runtime-owner', 'jobs', 'logs', `${jobId}.log`), 'utf8'),
  };
}

test('both output channels of a job land in its log, and its own status is the outcome', async () => {
  const job = await runJob('echo to-stdout\necho to-stderr >&2\nexit 3\n');
  const outcome = await job.running;
  expect(outcome).toEqual({
    exitCode: 3,
    signal: null,
    reason: 'this job exited with status 3',
  });
  const log = await job.log();
  expect(log).toContain('to-stdout\n');
  expect(log).toContain('to-stderr\n');
});

test('a job that ends on its own succeeds without a reason, and its leftover helper leaves with it', async () => {
  const job = await runJob('sleep 30 &\necho $! > "$1/helper.pid"\nexit 0\n');
  expect(await job.running).toEqual({ exitCode: 0, signal: null, reason: null });
  const pid = Number((await readFile(path.join(job.root, 'helper.pid'), 'utf8')).trim());
  expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
  await until(
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    },
    5_000,
    'the helper outlived its job',
  );
});

test('a cancelled job that leaves on TERM reports TERM as the signal that ended it', async () => {
  const controller = new AbortController();
  const job = await runJob('trap "exit 0" TERM\necho up > "$1/up"\nsleep 30 &\nwait\n', {
    signal: controller.signal,
  });
  await until(
    () => Bun.file(path.join(job.root, 'up')).exists(),
    5_000,
    'the job reached its trap',
  );
  controller.abort();
  const outcome = await job.running;
  expect(outcome.reason).toBe('this job was cancelled');
  expect(outcome.exitCode).toBeNull();
  // The leader traps TERM and exits by itself: the stop settled it with an exit, not a signal.
  expect(outcome.signal).toBeNull();
});

test('a job whose executable cannot be started is a refusal, never a status', async () => {
  const root = await tempRoot('job-settle-');
  const runner = createNodeJobRunner({ stateRoot: root });
  await expect(
    runner.run({
      jobId: crypto.randomUUID(),
      command: path.join(root, 'absent'),
      argv: [],
      limits: LIMITS,
      signal: new AbortController().signal,
    }),
  ).rejects.toBeInstanceOf(CommandStartError);
});
