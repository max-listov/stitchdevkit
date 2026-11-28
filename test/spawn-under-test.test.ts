import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import { until } from './fixtures/until.ts';

const tempRoot = temporaryRoots();

const SPAWN_MODULE = path.join(import.meta.dir, 'fixtures/run-process.ts');

const exists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // tolerates: `kill(pid, 0)` throws exactly when no such process exists, which is the answer.
    return false;
  }
};

/** The group of a process, as the kernel reports it. */
async function groupOf(pid: number): Promise<number> {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  const afterName = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return Number(afterName[2]);
}

/** A shell that starts a grandchild, prints its pid, and waits: a leader with a member. */
const LEADER_WITH_MEMBER = 'sleep 120 & echo $!; wait';

async function firstLine(child: { stdout: ReadableStream<Uint8Array> }): Promise<string> {
  const reader = child.stdout.getReader();
  const chunk = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(chunk.value).trim();
}

describe('spawnUnderTest', () => {
  test('the process leads a group of its own, and stopping the group takes its members with it', async () => {
    const child = spawnUnderTest(['sh', '-c', LEADER_WITH_MEMBER], { stdout: 'pipe' });
    const member = Number(await firstLine(child));
    expect(exists(member)).toBe(true);
    /* Positive control: the leader leads a group, the member is in it, and it is not ours. */
    expect(await groupOf(child.pid)).toBe(child.pid);
    expect(await groupOf(member)).toBe(child.pid);
    expect(await groupOf(process.pid)).not.toBe(child.pid);

    await stopProcessGroup(child);

    await child.exited;
    expect(exists(member)).toBe(false);
    expect(exists(child.pid)).toBe(false);
  });

  test('a process that ignores TERM is stopped with KILL', async () => {
    const child = spawnUnderTest(
      ['sh', '-c', 'trap "" TERM; echo ready; while :; do sleep 1; done'],
      { stdout: 'pipe' },
    );
    expect(await firstLine(child)).toBe('ready');

    await stopProcessGroup(child);

    expect(exists(child.pid)).toBe(false);
  });

  test('stopping a group that is already gone is not an error', async () => {
    const child = spawnUnderTest(['true']);
    await child.exited;
    await stopProcessGroup(child);
    expect(exists(child.pid)).toBe(false);
  });

  test('the process keeps the pipes and options of a plain spawn', async () => {
    const child = spawnUnderTest(['sh', '-c', 'cat; echo done'], {
      stdin: 'pipe',
      stdout: 'pipe',
    });
    child.stdin.write('echoed\n');
    child.stdin.end();
    expect(await streamText(child.stdout)).toBe('echoed\ndone\n');
    expect(await child.exited).toBe(0);
  });
});

/*
 * The end of a test is judged by the test runner, so the refusal is proved the way it is met: a
 * test file of its own runs under `bun test`, and what it did and what became of its process is
 * read from outside.
 */
const FIXTURE = `
import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { spawnUnderTest, stopProcessGroup } from ${JSON.stringify(SPAWN_MODULE)};

const mode = process.env.UNDER_TEST_MODE;
const pidFile = process.env.UNDER_TEST_PIDS;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('the case', async () => {
  const child = spawnUnderTest(['sh', '-c', 'sleep 120 & echo $!; wait'], {
    stdout: 'pipe',
    ...(mode === 'leader-only-group' ? { detached: false } : {}),
  });
  const reader = child.stdout.getReader();
  const member = Number(new TextDecoder().decode((await reader.read()).value).trim());
  writeFileSync(pidFile, JSON.stringify([child.pid, member]));
  expect(alive(member)).toBe(true);
  if (mode === 'stops-itself') await stopProcessGroup(child);
  if (mode === 'kills-the-leader-only') {
    child.kill('SIGKILL');
    await child.exited;
    expect(alive(member)).toBe(true);
  }
});
`;

async function runCase(
  mode: string,
): Promise<{ exitCode: number; output: string; pids: number[] }> {
  const root = await tempRoot('under-test-case-');
  const file = path.join(root, 'case.test.ts');
  const pidFile = path.join(root, 'pids.json');
  await Bun.write(file, FIXTURE);
  const result = await runProcess([process.execPath, 'test', file], root, {
    environmentWith: { UNDER_TEST_MODE: mode, UNDER_TEST_PIDS: pidFile },
    timeoutMs: 60_000,
  });
  const pids: unknown = JSON.parse(await readFile(pidFile, 'utf8'));
  if (!Array.isArray(pids) || !pids.every((pid) => typeof pid === 'number'))
    throw new Error(`the case wrote no pids: ${String(pids)}`);
  return {
    exitCode: result.exitCode,
    output: `${result.stdout}\n${result.stderr}`,
    pids,
  };
}

describe('a test that ends with a live process group', () => {
  test('fails, names the process, and leaves nothing alive', async () => {
    const outcome = await runCase('leaves-everything');
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.output).toContain('The test ended with a live process group');
    expect(outcome.output).toContain('sleep 120 & echo $!; wait');
    await until(() => outcome.pids.every((pid) => !exists(pid)), 5_000);
  }, 60_000);

  test('fails when the leader was killed and a member of its group still lives', async () => {
    const outcome = await runCase('kills-the-leader-only');
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.output).toContain('The test ended with a live process group');
    await until(() => outcome.pids.every((pid) => !exists(pid)), 5_000);
  }, 60_000);

  test('negative control: a test that stops the group itself passes, and nothing is left', async () => {
    const outcome = await runCase('stops-itself');
    expect(outcome.output).not.toContain('live process group');
    expect(outcome.exitCode).toBe(0);
    expect(outcome.pids.every((pid) => !exists(pid))).toBe(true);
  }, 60_000);

  test('a process started without a group of its own is judged by its leader alone', async () => {
    const outcome = await runCase('leader-only-group');
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.output).toContain('The test ended with a live process group');
    const [leader] = outcome.pids;
    await until(() => leader !== undefined && !exists(leader), 5_000);
    /* Only the leader was tracked, so its member is the caller's to reap: it is the control. */
    const member = outcome.pids[1];
    if (member !== undefined && exists(member)) process.kill(member, 'SIGKILL');
  }, 60_000);
});
