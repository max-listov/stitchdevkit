import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withObservationJournalLock } from '../src/node/observation/observation-journal.ts';
import { nodeStateLockFile, withNodeStateLock } from '../src/node/state-lock.ts';

const tempRoot = temporaryRoots();

test('a node lock dies with its holder, and whatever a crashed writer left in the file holds nothing', async () => {
  const stateRoot = await fixture();
  const file = nodeStateLockFile(stateRoot, 'dead');
  const child = spawnUnderTest(
    [
      process.execPath,
      path.join(import.meta.dir, 'fixtures/node-lock-holder.ts'),
      stateRoot,
      'dead',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  try {
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('held');
    reader.releaseLock();
    await expect(
      withNodeStateLock({ stateRoot, name: 'dead', waitMs: 20 }, async () => undefined),
    ).rejects.toThrow('node-state-lock-timeout');
    child.kill('SIGKILL');
    await child.exited;
    await stopProcessGroup(child);
    expect(
      await withNodeStateLock({ stateRoot, name: 'dead' }, async () => 'recovered'),
    ).toBe('recovered');
    /* The file stays: nothing deletes a lock file, so no taker can unlink a successor's inode. */
    expect(await Bun.file(file).exists()).toBe(true);
    for (const record of [
      '',
      '{',
      JSON.stringify({
        pid: process.pid,
        host: 'foreign-machine',
        acquiredAt: '2000-01-01',
      }),
      JSON.stringify({ pid: process.pid, host: 'legacy', acquiredAt: '2000-01-01' }),
      JSON.stringify({}),
    ]) {
      await writeFile(file, record);
      expect(
        await withNodeStateLock(
          { stateRoot, name: 'dead', waitMs: 200 },
          async () => 'taken',
        ),
      ).toBe('taken');
    }
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
});

test('a writer that dies after creating the lock file and before recording itself blocks nobody', async () => {
  const stateRoot = await fixture();
  const file = nodeStateLockFile(stateRoot, 'crash-before-record');
  await mkdir(path.dirname(file), { recursive: true });
  /* The primitive creates the file, then writes its trace; die between the two. */
  const child = spawnUnderTest(
    [
      process.execPath,
      '-e',
      `const {openSync} = require('node:fs'); openSync(${JSON.stringify(file)}, 'a+', 0o640); process.kill(process.pid, 'SIGKILL');`,
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  );
  await child.exited;
  expect((await stat(file)).size).toBe(0);
  expect(
    await withNodeStateLock(
      { stateRoot, name: 'crash-before-record', waitMs: 200 },
      async () => 'taken',
    ),
  ).toBe('taken');
});

test('the journal lock serializes accepted actions', async () => {
  const stateRoot = await fixture();
  const counterFile = path.join(stateRoot, 'counter');
  await writeFile(counterFile, '0');
  await Promise.all(
    Array.from({ length: 12 }, () =>
      withObservationJournalLock(stateRoot, async () => {
        const before = Number(await readFile(counterFile, 'utf8'));
        // sleeps: widens the read-modify-write so an unlocked second owner would lose an increment.
        await Bun.sleep(1);
        await writeFile(counterFile, String(before + 1));
      }),
    ),
  );
  expect(await readFile(counterFile, 'utf8')).toBe('12');
});
async function fixture() {
  const root = await tempRoot('native-lock-owner-');
  return root;
}
test('aged live owner keeps exclusion and cancelled queued operation never begins', async () => {
  const stateRoot = await fixture();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const a = withNodeStateLock({ stateRoot, name: 'authority' }, async () => {
    entered.resolve();
    await finish.promise;
  });
  await entered.promise;
  const old = new Date(Date.now() - 120_000);
  await utimes(nodeStateLockFile(stateRoot, 'authority'), old, old);
  let calls = 0;
  await expect(
    withNodeStateLock({ stateRoot, name: 'authority', waitMs: 30 }, async () => {
      calls++;
    }),
  ).rejects.toThrow('node-state-lock-timeout');
  const cancel = new AbortController();
  const queued = withNodeStateLock(
    { stateRoot, name: 'authority', signal: cancel.signal },
    async () => {
      calls++;
    },
  );
  cancel.abort(new Error('cancel queued'));
  await expect(queued).rejects.toThrow('cancel queued');
  finish.resolve();
  await a;
  expect(calls).toBe(0);
  expect(
    await withNodeStateLock({ stateRoot, name: 'authority' }, async () => 'next'),
  ).toBe('next');
});
