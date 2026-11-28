import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  requireProcess,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilModulePath } from '../../../../test/fixtures/until.ts';
import { kernelFileLockIsAvailable } from '../src/system/kernel-file-lock.ts';
import { launcherObservationNodeScript } from '../src/transports/launcher-observation.ts';
import {
  controlStatusNodeScript,
  portableNodeScript,
} from '../src/transports/portable-userland.ts';
import { cancelNodeScript } from '../src/transports/release-control.ts';
import { identityGuardScript, reanchorScript } from '../src/transports/repair.ts';
import { currentReleaseNodeScript } from '../src/transports/repository.ts';
import { retainedRollbackCommand } from '../src/transports/rollback.ts';
import { servingRunnerNodeScript } from '../src/transports/serving-runner.ts';
import {
  environmentOn,
  GNU_ONLY_TOOLS,
  macLikeBin,
} from './fixtures/mac-like-userland.ts';

/*
 * Every script a transport runs on a node over ssh, run here exactly as it is sent, on a PATH
 * that holds only what a Mac has: no sha256sum, no flock, no readlink that takes -f. Before
 * this, each of them called the GNU tool by name and a Mac node failed with `exit 127` in the
 * middle of the operation. The scripts now carry the launcher's portable block, and these tests
 * are what makes that a fact rather than a reading of the code.
 */

const tempRoot = temporaryRoots();
const sha = 'c'.repeat(40);
const active = 'd'.repeat(40);

/** A runner that records every call and answers the launcher's two questions about its lock. */
const RUNNER = `
import { appendFileSync } from 'node:fs';
const command = process.argv.slice(2).join(' ');
appendFileSync(process.env.DEVKIT_TEST_CALLS, command + '\\n');
if (process.argv[2] === 'lock-file') console.log(process.env.DEVKIT_TEST_LOCK);
else if (process.argv[2] === 'lock-wait-seconds') console.log('1');
else console.log('ran ' + command);
`;

/** A staged runner directory: the runner, the observer and their checksums, as the node keeps them. */
async function stagedRunner(): Promise<{ root: string; calls: string; lock: string }> {
  const root = await tempRoot('devkit-node-runner-');
  await writeFile(path.join(root, 'release-runner.js'), RUNNER);
  await writeFile(path.join(root, 'observer.js'), RUNNER);
  await requireProcess(
    ['bash', '-c', 'sha256sum release-runner.js observer.js > checksums.sha256'],
    root,
  );
  return {
    root,
    calls: path.join(root, 'calls'),
    lock: path.join(root, 'state/release.lock'),
  };
}

async function onMac(
  script: string,
  args: string[],
  runner: { calls: string; lock: string },
  bin?: string,
) {
  return runProcess(
    ['bash', '-c', script, 'node-script', ...args],
    path.dirname(runner.calls),
    {
      environment: environmentOn(bin ?? (await macLikeBin()), {
        DEVKIT_TEST_CALLS: runner.calls,
        DEVKIT_TEST_LOCK: runner.lock,
      }),
    },
  );
}

const calls = async (file: string): Promise<string[]> =>
  (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);

describe('node scripts on a userland with neither sha256sum, flock nor readlink -f', () => {
  test('the host really lacks the GNU tools', async () => {
    const bin = await macLikeBin({ readlink: 'without -f' });
    for (const tool of GNU_ONLY_TOOLS) {
      const probe = await runProcess(['bash', '-c', `command -v ${tool}`], bin, {
        environment: environmentOn(bin),
      });
      expect(probe.exitCode).not.toBe(0);
    }
    const readlink = await runProcess(['bash', '-c', 'readlink -f /'], bin, {
      environment: environmentOn(bin),
    });
    expect(readlink.exitCode).not.toBe(0);
  });

  const verifiedRuns: Array<{
    name: string;
    script: (root: string) => string;
    args: (root: string) => string[];
    expected: string[];
  }> = [
    {
      name: 'control status',
      script: controlStatusNodeScript,
      args: () => [],
      expected: ['control-status'],
    },
    {
      name: 'cancel',
      script: (root) => cancelNodeScript(root, sha),
      args: () => [],
      expected: [`cancel --sha ${sha}`],
    },
    {
      name: 'a serving-runner command without the lock',
      script: (root) =>
        servingRunnerNodeScript({ remoteRoot: root, lock: false, command: 'gc' }),
      args: () => [],
      expected: ['gc'],
    },
    {
      name: 'a serving-runner command under the lock',
      script: (root) =>
        servingRunnerNodeScript({ remoteRoot: root, lock: true, command: 'gc' }),
      args: () => [],
      expected: ['lock-file', 'lock-wait-seconds', 'gc'],
    },
    {
      name: 'retained rollback',
      script: (root) =>
        portableNodeScript(
          `LOCK_FILE=$1\n${retainedRollbackCommand(root, { sha, previousSha: active })}`,
        ),
      args: (root) => [path.join(root, 'state/release.lock')],
      expected: ['lock-file', `rollback --sha ${sha} --expected-current ${active}`],
    },
    {
      name: 'launcher observation',
      script: () => launcherObservationNodeScript(),
      args: (root) => [root, 'invocation-1', sha, '42'],
      expected: [`observe invocation-1 ${sha} 42`],
    },
  ];

  for (const run of verifiedRuns) {
    test(`${run.name}: verifies the runner, then runs it`, async () => {
      const runner = await stagedRunner();
      const result = await onMac(run.script(runner.root), run.args(runner.root), runner);
      expect(result).toMatchObject({ exitCode: 0, stderr: '' });
      expect(await calls(runner.calls)).toEqual(run.expected);
    });

    test(`${run.name}: refuses a runner whose bytes changed and runs nothing`, async () => {
      const runner = await stagedRunner();
      await writeFile(
        path.join(runner.root, 'release-runner.js'),
        `${RUNNER}\n// changed\n`,
      );
      await writeFile(path.join(runner.root, 'observer.js'), `${RUNNER}\n// changed\n`);
      const result = await onMac(run.script(runner.root), run.args(runner.root), runner);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(': FAILED');
      expect(result.stderr).not.toContain('command not found');
      expect(await calls(runner.calls)).toEqual([]);
    });
  }

  test('rollback waits for a lock another holder keeps, and gives up naming it', async () => {
    const runner = await stagedRunner();
    await mkdir(path.dirname(runner.lock), { recursive: true });
    const held = path.join(runner.root, 'held');
    const release = path.join(runner.root, 'release');
    const holder = spawnUnderTest(
      [
        'perl',
        '-MFcntl=:flock',
        '-e',
        'open(my $f, ">", $ARGV[0]) or die; flock($f, LOCK_EX) or die; open(my $m, ">", $ARGV[1]); close $m; sleep 1 until -e $ARGV[2];',
        runner.lock,
        held,
        release,
      ],
      { cwd: runner.root, stdout: 'pipe', stderr: 'pipe' },
    );
    await until(async () => Bun.file(held).exists(), 15_000, 'the holder took the lock');
    const result = await onMac(
      servingRunnerNodeScript({
        remoteRoot: runner.root,
        lock: true,
        command: 'manual-rollback',
      }),
      [],
      runner,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('release-lock-wait-timed-out');
    expect(await calls(runner.calls)).toEqual(['lock-file', 'lock-wait-seconds']);
    await writeFile(release, '');
    expect((await collectProcess(holder)).exitCode).toBe(0);
  }, 60_000);

  test('the retained runner holds the deploy lock after its shell stops', async () => {
    const current = await stagedRunner();
    const retained = await stagedRunner();
    const entered = path.join(retained.root, 'entered');
    const finish = path.join(retained.root, 'finish');
    await writeFile(
      path.join(retained.root, 'release-runner.js'),
      `${RUNNER}
import { until } from ${JSON.stringify(untilModulePath)};
if (process.argv[2] === 'rollback') {
  await Bun.write(${JSON.stringify(entered)}, '');
  await until(() => Bun.file(${JSON.stringify(finish)}).exists(), 15_000);
}
`,
    );
    await requireProcess(
      ['bash', '-c', 'sha256sum release-runner.js observer.js > checksums.sha256'],
      retained.root,
    );
    const script = servingRunnerNodeScript({
      remoteRoot: current.root,
      lock: true,
      command: `prepare && (${retainedRollbackCommand(retained.root, { sha, previousSha: active })})`,
    });
    const shell = spawnUnderTest(['bash', '-c', script], {
      cwd: current.root,
      stdout: 'ignore',
      stderr: 'inherit',
      env: environmentOn(await macLikeBin(), {
        DEVKIT_TEST_CALLS: current.calls,
        DEVKIT_TEST_LOCK: current.lock,
      }),
    });
    try {
      await until(() => Bun.file(entered).exists(), 10_000);
      shell.kill('SIGKILL');
      await shell.exited;
      expect(await kernelFileLockIsAvailable(current.lock)).toBeFalse();
      await writeFile(finish, '');
      await until(() => kernelFileLockIsAvailable(current.lock), 10_000);
    } finally {
      await stopProcessGroup(shell);
    }
  }, 30_000);

  const readlinks: Array<'with -f' | 'without -f'> = ['with -f', 'without -f'];
  for (const readlink of readlinks)
    test(`the serving release is named through a readlink ${readlink}`, async () => {
      const bin = await macLikeBin(readlink === 'without -f' ? { readlink } : {});
      const runtime = await tempRoot('devkit-node-current-');
      await mkdir(path.join(runtime, 'releases', sha), { recursive: true });
      await symlink(path.join('releases', sha), path.join(runtime, 'current'));
      const pointer = path.join(runtime, 'state/runtime/lineage/current');
      await mkdir(path.dirname(pointer), { recursive: true });
      await writeFile(pointer, `${sha}\n${active}\n`);
      const result = await runProcess(
        [
          'bash',
          '-c',
          currentReleaseNodeScript(),
          'release-current',
          path.join(runtime, 'current'),
          pointer,
          '',
          'identity',
        ],
        runtime,
        { environment: environmentOn(bin) },
      );
      expect(result).toMatchObject({
        exitCode: 0,
        stderr: '',
        stdout: `${sha} ${active}`,
      });
    });
});

describe('history maintenance on a userland without GNU tools', () => {
  async function repository() {
    const root = await tempRoot('devkit-node-history-');
    const work = path.join(root, 'work');
    const git = (cwd: string, ...args: string[]) =>
      requireProcess(
        ['git', '-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args],
        cwd,
      );
    await mkdir(work);
    await git(work, 'init', '-b', 'main');
    await writeFile(path.join(work, 'note'), 'one\n');
    await git(work, 'add', 'note');
    await git(work, 'commit', '-m', 'one');
    const head = await git(work, 'rev-parse', 'HEAD');
    const tree = await git(work, 'rev-parse', 'HEAD^{tree}');
    const repo = path.join(root, 'repository.git');
    await git(root, 'clone', '--bare', work, repo);
    const bundle = path.join(root, 'history.bundle');
    await git(work, 'bundle', 'create', bundle, 'main');
    const runtime = path.join(root, 'runtime');
    await mkdir(path.join(runtime, 'releases', head), { recursive: true });
    await symlink(path.join('releases', head), path.join(runtime, 'current'));
    return { root, repo, bundle, runtime, head, tree };
  }

  test('the identity guard takes the lock, resolves current and fetches the bundle', async () => {
    const r = await repository();
    const bin = await macLikeBin({ readlink: 'without -f' });
    const result = await runProcess(
      [
        'bash',
        '-c',
        identityGuardScript(),
        'history-maintenance',
        r.repo,
        r.runtime,
        r.bundle,
        'main',
        r.head,
        r.head,
        '1',
      ],
      r.root,
      { environment: environmentOn(bin) },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split('\n').at(-1)).toBe(r.head);
  });

  test('re-anchoring checks the receipt by its digest, and refuses one that differs', async () => {
    const r = await repository();
    const bin = await macLikeBin({ readlink: 'without -f' });
    const receipt = path.join(r.root, 'receipt.json');
    await writeFile(receipt, '{"receipt":true}\n');
    const digest =
      (await requireProcess(['sha256sum', receipt], r.root)).split(' ')[0] ?? '';
    const receiptTarget = path.join(r.runtime, 'state/runtime/lineage/receipts/one.json');
    const run = (receiptSha: string) =>
      runProcess(
        [
          'bash',
          '-c',
          reanchorScript(),
          'history-maintenance',
          r.repo,
          r.runtime,
          r.bundle,
          receipt,
          receiptSha,
          receiptTarget,
          'main',
          r.head,
          r.head,
          r.head,
          r.head,
          r.tree,
          '1',
        ],
        r.root,
        { environment: environmentOn(bin) },
      );
    const refused = await run('0'.repeat(64));
    expect(refused.exitCode).toBe(5);
    expect(refused.stderr).toContain('lineage receipt checksum mismatch');

    const accepted = await run(digest);
    expect(accepted.stderr).not.toContain('command not found');
    expect(accepted.exitCode).toBe(0);
    expect(await readFile(receiptTarget, 'utf8')).toBe('{"receipt":true}\n');
    expect(
      await readFile(path.join(r.runtime, 'state/runtime/lineage/current'), 'utf8'),
    ).toBe(
      `${path.basename(await realpath(path.join(r.runtime, 'current')))}\n${r.head}\n`,
    );
  });
});
