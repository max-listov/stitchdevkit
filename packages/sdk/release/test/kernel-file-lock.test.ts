import { describe, expect, test } from 'bun:test';
import { chmod, copyFile, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  runProcessSync,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  kernelFileLockIsAvailable,
  withKernelFileLock,
} from '../src/system/kernel-file-lock.ts';

const tempRoot = temporaryRoots();

test('cancellation prevents admission but never interrupts an action already holding the lock', async () => {
  const root = await tempRoot('devkit-kernel-lock-');
  const lock = path.join(root, 'cancel.lock');
  const lifetime = new AbortController();
  let completed = false;
  await withKernelFileLock(
    lock,
    async () => {
      lifetime.abort();
      // sleeps: lets the abort propagate; the lock must stay held through it.
      await Bun.sleep(1);
      expect(await kernelFileLockIsAvailable(lock)).toBe(false);
      completed = true;
    },
    lifetime.signal,
  );
  expect(completed).toBe(true);
  expect(await kernelFileLockIsAvailable(lock)).toBe(true);
  await expect(
    withKernelFileLock(
      lock,
      async () => {
        throw new Error('an aborted waiter entered the action');
      },
      lifetime.signal,
    ),
  ).rejects.toBe(lifetime.signal.reason);
});

test('kernel file lock releases ownership when the owning process dies', async () => {
  const root = await tempRoot('devkit-kernel-lock-');
  const lockFile = path.join(root, 'owner.lock');
  const readyFile = path.join(root, 'ready');
  const moduleUrl = pathToFileURL(
    path.resolve(import.meta.dir, '../src/system/kernel-file-lock.ts'),
  ).href;
  const child = spawnUnderTest(
    [
      'bun',
      '-e',
      `import {withKernelFileLock} from ${JSON.stringify(moduleUrl)}; await withKernelFileLock(${JSON.stringify(lockFile)}, async()=>{await Bun.write(${JSON.stringify(readyFile)},'ready'); await Bun.sleep(60_000);});`,
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' },
  );
  await until(() => Bun.file(readyFile).exists(), 5_000);
  expect(await Bun.file(readyFile).exists()).toBe(true);
  child.kill('SIGKILL');
  await child.exited;
  await stopProcessGroup(child);
  let acquired = false;
  await withKernelFileLock(lockFile, async () => {
    acquired = true;
  });
  expect(acquired).toBe(true);
});

/*
 * The line inside the lock file is a trace, not a claim: the kernel holds the
 * lock on the descriptor and releases it when the process disappears. It is
 * shaped like a pid-file, though, and a neighbour read a twenty-nine hour old
 * line as a live holder and reported a production node stuck. It now says
 * which mechanism to believe, and from which machine.
 */
describe('what the lock file says about itself', () => {
  test('it names the holder, the host and its own irrelevance to blocking', async () => {
    const directory = await tempRoot('kernel-lock-trace-');
    const lockFile = path.join(directory, 'journal.lock');
    await withKernelFileLock(lockFile, async () => undefined);
    const trace = JSON.parse(await Bun.file(lockFile).text());
    expect(trace.holder).toBe('kernel-flock');
    expect(trace.host).toBe(hostname());
    expect(trace.pid).toBe(process.pid);
    expect(trace.note).toContain('blocks nothing');
    /* And the lock is free the moment the action returned. */
    expect(await kernelFileLockIsAvailable(lockFile)).toBe(true);
  });
});

/*
 * A creator's umask narrows the mode `open` applies: 077 turns 0640 into 0600 and a second
 * user of the group is then refused. The process under test starts with that umask in a
 * subprocess, because a test never changes its own.
 */
const GROUP_READABLE_LOCK_MODE = 0o640;
const STRICT_UMASK_SCRIPT = (moduleUrl: string, lockFile: string) =>
  `umask 077 && exec bun -e 'import {withKernelFileLock} from ${JSON.stringify(moduleUrl)}; await withKernelFileLock(${JSON.stringify(lockFile)}, async()=>undefined);'`;

test('a lock file created under umask 077 still carries its declared group mode', async () => {
  const root = await tempRoot('devkit-kernel-lock-');
  const lockFile = path.join(root, 'locks', 'umask.lock');
  const moduleUrl = pathToFileURL(
    path.resolve(import.meta.dir, '../src/system/kernel-file-lock.ts'),
  ).href;
  const { exitCode, stderr } = await runProcess(
    ['sh', '-c', STRICT_UMASK_SCRIPT(moduleUrl, lockFile)],
    process.cwd(),
  );
  expect(exitCode, stderr).toBe(0);
  expect((await stat(lockFile)).mode & 0o777).toBe(GROUP_READABLE_LOCK_MODE);
});

test('a preserved lock retains its trace and mode until an ordinary writer claims it', async () => {
  const root = await tempRoot('devkit-kernel-lock-');
  const lockFile = path.join(root, 'narrow.lock');
  await Bun.write(lockFile, 'original trace');
  await chmod(lockFile, 0o600);
  expect(
    await withKernelFileLock(lockFile, async () => 'held', undefined, undefined, {
      preserveExisting: true,
    }),
  ).toBe('held');
  expect(await Bun.file(lockFile).text()).toBe('original trace');
  expect((await stat(lockFile)).mode & 0o777).toBe(0o600);
  await withKernelFileLock(lockFile, async () => undefined);
  expect((await stat(lockFile)).mode & 0o777).toBe(GROUP_READABLE_LOCK_MODE);
});

test('the lock this platform names actually locks', async () => {
  const root = await tempRoot('devkit-kernel-lock-');
  const lockFile = path.join(root, 'available.lock');
  expect(await kernelFileLockIsAvailable(lockFile)).toBe(true);
  /* Held by this process, a second taker must be refused rather than queued. */
  await withKernelFileLock(lockFile, async () => {
    expect(await kernelFileLockIsAvailable(lockFile)).toBe(false);
  });
  expect(await kernelFileLockIsAvailable(lockFile)).toBe(true);
});

/*
 * A lock file belongs to whoever created it first. A second user in its group
 * can read it and cannot append: that user still takes the lock through a
 * read-only descriptor, and it leaves the writer's trace alone. Needs root to
 * become another user, so the file's own descriptor and the other user's meet
 * on one kernel lock.
 */
testRequiring(needs.root())(
  'a user who can only read the lock file takes the lock without writing a trace',
  async () => {
    const root = await tempRoot.under('/tmp', 'devkit-kernel-lock-uid-');
    await chmod(root, 0o755);
    const bundle = runProcessSync(
      [
        process.execPath,
        'build',
        '--target',
        'bun',
        path.resolve(import.meta.dir, '../src/system/kernel-file-lock.ts'),
        '--outdir',
        root,
      ],
      process.cwd(),
      { timeoutMs: 10_000 },
    );
    expect(bundle.exitCode).toBe(0);
    // A private interpreter copy is accessible to this UID without changing the
    // shared runtime inode/ctime while native admission hashes it in another worker.
    await copyFile(process.execPath, path.join(root, 'bun'));
    const lockFile = path.join(root, 'shared.lock');
    await withKernelFileLock(lockFile, async () => undefined);
    await chmod(lockFile, 0o640);
    const trace = await Bun.file(lockFile).text();
    await Bun.write(
      path.join(root, 'taker.js'),
      `import { withKernelFileLock } from './kernel-file-lock.js';
       console.log(await withKernelFileLock(${JSON.stringify(lockFile)}, async () => 'taken', undefined, 300));`,
    );
    /* The other user reads what this process wrote whatever umask the run was started under. */
    await Promise.all([
      chmod(path.join(root, 'bun'), 0o755),
      chmod(path.join(root, 'kernel-file-lock.js'), 0o644),
      chmod(path.join(root, 'taker.js'), 0o644),
    ]);
    const taker = (gid: number) =>
      runProcessSync([path.join(root, 'bun'), path.join(root, 'taker.js')], root, {
        uid: 65534,
        gid,
        timeoutMs: 10_000,
      });
    const reader = taker(process.getgid?.() ?? 0);
    expect(reader.stdout, reader.stderr).toBe('taken');
    expect(await Bun.file(lockFile).text()).toBe(trace);
    /* Not in the file's group, the user is refused with the real cause, not a timeout. */
    const stranger = taker(65534);
    expect(stranger.exitCode).not.toBe(0);
    expect(stranger.stderr).toContain('EACCES');
  },
  20_000,
);
