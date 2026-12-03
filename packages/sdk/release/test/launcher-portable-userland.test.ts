import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until, untilRead } from '../../../../test/fixtures/until.ts';
import { portableUserlandBlock } from '../src/transports/portable-userland.ts';
import { writeLauncherArtifact } from './fixtures/launcher-artifact.ts';
import {
  environmentOn,
  GNU_ONLY_TOOLS,
  macLikeBin,
} from './fixtures/mac-like-userland.ts';

const tempRoot = temporaryRoots();
const sha = 'c'.repeat(40);

/*
 * The launcher is a shell script that runs where it is dropped. On Linux that userland is GNU
 * coreutils and util-linux; on macOS it is not: there is no sha256sum, no flock, no getent and no
 * systemd-run, and what stands in for them is shasum and perl. These tests run the shipped script on
 * a PATH that holds only the tools such a host has, so the fallbacks are the code that executes,
 * not code that is read and believed.
 */

/** A runner that answers the launcher's questions, then runs its command the way `behaviour` says. */
function runner(runtime: string, behaviour: 'succeeds' | 'holds the engine'): string {
  return `
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
const runtime = ${JSON.stringify(runtime)};
const command = process.argv[2];
if (command === 'lock-file') console.log(runtime + '/state/runtime/release.lock');
else if (command === 'lock-wait-seconds') console.log('1');
else if (command === 'runtime-root') console.log(runtime);
else if (command === 'launcher-settings') console.log(runtime + '/state/runtime/release.lock\\n1\\n' + runtime);
else if (command === 'gc') writeFileSync(runtime + '/gc-ran', process.argv.slice(2).join(' '));
else {
  mkdirSync(runtime, { recursive: true });
  writeFileSync(runtime + '/engine-' + process.pid, command);
  ${
    behaviour === 'holds the engine'
      ? `await new Promise((resolve) => { const timer = setInterval(() => { if (existsSync(runtime + '/release-engine')) { clearInterval(timer); resolve(undefined); } }, 25); });`
      : ''
  }
}
`;
}

async function artifactFor(runtime: string, behaviour: 'succeeds' | 'holds the engine') {
  /* The launcher's approved absolute scratch boundary. */
  const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
  await writeLauncherArtifact(artifact, runtime, sha, runner(runtime, behaviour));
  return artifact;
}

describe('the shipped launcher on a userland with neither sha256sum, flock, getent nor systemd-run', () => {
  test('the host really lacks them, so what runs below is the fallback', async () => {
    const bin = await macLikeBin();
    for (const tool of GNU_ONLY_TOOLS) {
      const probe = await runProcess(['bash', '-c', `command -v ${tool}`], bin, {
        environment: environmentOn(bin),
      });
      expect(probe.exitCode).not.toBe(0);
    }
  });

  test('verifies, locks, runs, keeps its runner and starts housekeeping', async () => {
    const bin = await macLikeBin();
    const runtime = await tempRoot('devkit-mac-like-runtime-');
    const artifact = await artifactFor(runtime, 'succeeds');
    const result = await runProcess(
      ['bash', path.join(artifact, 'release-launcher.sh'), '--sha', sha],
      artifact,
      {
        environment: environmentOn(bin),
        leaves:
          'the housekeeping process the launcher starts on a host with no service manager',
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('release-sha: OK');
    expect(result.stderr).not.toContain('Release GC scheduling failed');

    /* The runner a rollback to this release will run is kept, and its checksums are the real thing. */
    const kept = path.join(runtime, 'state/runtime/runners', sha);
    expect(await readFile(path.join(kept, 'release-sha'), 'utf8')).toBe(`${sha}\n`);
    const gnu = await runProcess(['sha256sum', '--check', 'checksums.sha256'], kept);
    expect(gnu.exitCode).toBe(0);

    /* Housekeeping ran as a process of its own, verified the kept runner and asked for the collection. */
    const gcCommand = await untilRead(
      async () => {
        const result = Bun.file(path.join(runtime, 'gc-ran'));
        return (await result.exists()) ? await result.text() : null;
      },
      (command) => command === `gc --sha ${sha}`,
      15_000,
      'the housekeeping process finished the kept runner command',
    );
    expect(gcCommand).toBe(`gc --sha ${sha}`);
  }, 60_000);

  test('refuses an artifact whose bytes changed, and runs nothing', async () => {
    const bin = await macLikeBin();
    const runtime = await tempRoot('devkit-mac-like-runtime-');
    const artifact = await artifactFor(runtime, 'succeeds');
    await writeFile(path.join(artifact, 'release-plan.json'), '{"tampered":true}');
    const result = await runProcess(
      ['bash', path.join(artifact, 'release-launcher.sh'), '--sha', sha],
      artifact,
      { environment: environmentOn(bin) },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('release-plan.json: FAILED');
    expect(
      (await stat(path.join(runtime, 'state')).catch(() => null))?.isDirectory(),
    ).not.toBe(true);
  }, 60_000);

  test('a second release waits for the lock the first holds, and gives up naming it', async () => {
    const bin = await macLikeBin();
    const runtime = await tempRoot('devkit-mac-like-runtime-');
    const first = await artifactFor(runtime, 'holds the engine');
    const holder = spawnUnderTest(
      ['bash', path.join(first, 'release-launcher.sh'), '--sha', sha],
      {
        cwd: first,
        env: environmentOn(bin),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    await until(
      async () => {
        const entries = await Array.fromAsync(new Bun.Glob('engine-*').scan(runtime));
        return entries.length === 1;
      },
      15_000,
      'the first release reached its engine and holds the lock',
    );

    /* The helper that took the lock has exited by now; the shell's own descriptor still holds it. */
    const second = await artifactFor(runtime, 'succeeds');
    const refused = await runProcess(
      ['bash', path.join(second, 'release-launcher.sh'), '--sha', sha],
      second,
      { environment: environmentOn(bin) },
    );
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('release-lock-wait-timed-out');
    expect(await Array.fromAsync(new Bun.Glob('engine-*').scan(runtime))).toHaveLength(1);

    /* Control: once the first lets go, the lock is free and the next release takes it. */
    await writeFile(path.join(runtime, 'release-engine'), '');
    expect((await collectProcess(holder)).exitCode).toBe(0);
    const third = await artifactFor(runtime, 'succeeds');
    const taken = await runProcess(
      ['bash', path.join(third, 'release-launcher.sh'), '--sha', sha],
      third,
      {
        environment: environmentOn(bin),
        leaves:
          'the housekeeping process the launcher starts on a host with no service manager',
      },
    );
    expect(taken.exitCode).toBe(0);
    expect(await Array.fromAsync(new Bun.Glob('engine-*').scan(runtime))).toHaveLength(2);
  }, 90_000);

  test('a detached release is refused before anything is admitted, and its staging is removed', async () => {
    const bin = await macLikeBin();
    const runtime = await tempRoot('devkit-mac-like-runtime-');
    const artifact = await artifactFor(runtime, 'succeeds');
    const invocation = randomUUID();
    const result = await runProcess(
      [
        'bash',
        path.join(artifact, 'release-launcher.sh'),
        '--detach',
        '--sha',
        sha,
        '--transport-run-id',
        `local-${invocation}`,
        '--invocation-id',
        invocation,
        '--plan-file',
        path.join(artifact, 'release-plan.json'),
        '--source-bundle',
        path.join(artifact, 'source.bundle'),
      ],
      artifact,
      { environment: environmentOn(bin) },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('release-detach-unsupported');
    /* Nothing was accepted, and the verified staging the launcher owned is gone. */
    expect(await stat(artifact).catch(() => null)).toBeNull();
    expect(await stat(path.join(runtime, 'state')).catch(() => null)).toBeNull();
  }, 60_000);
});

describe('the portable userland block of the shipped launcher', () => {
  /* The one reader of the block, the same the transports prefix their node scripts with. */
  const block = async (): Promise<string> => portableUserlandBlock();

  test('digests the way sha256sum does, on the other userland', async () => {
    const bin = await macLikeBin();
    const root = await tempRoot('devkit-launcher-digest-');
    await writeFile(path.join(root, 'sample'), 'bytes of a release\n');
    const ours = await runProcess(
      ['bash', '-c', `${await block()}\ndevkit_sha256 sample`],
      root,
      { environment: environmentOn(bin) },
    );
    const theirs = await runProcess(['sha256sum', 'sample'], root);
    expect(ours.exitCode).toBe(0);
    expect(ours.stdout).toBe(theirs.stdout);
  });

  test('the quiet check says nothing when the bytes are right and names the file when they are not', async () => {
    const bin = await macLikeBin();
    const root = await tempRoot('devkit-launcher-check-');
    await writeFile(path.join(root, 'sample'), 'bytes of a release\n');
    const sums = await runProcess(['sha256sum', 'sample'], root);
    await writeFile(path.join(root, 'checksums.sha256'), sums.stdout);
    const check = async () =>
      runProcess(
        ['bash', '-c', `${await block()}\ndevkit_sha256_check_quiet checksums.sha256`],
        root,
        {
          environment: environmentOn(bin),
        },
      );
    const good = await check();
    expect(good).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
    await writeFile(path.join(root, 'sample'), 'other bytes\n');
    const bad = await check();
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toContain('sample: FAILED');
  });

  const readlinks: Array<'with -f' | 'without -f'> = ['with -f', 'without -f'];
  for (const readlink of readlinks)
    test(`resolves a link to the path it finally names, with a readlink ${readlink}`, async () => {
      const bin = await macLikeBin(readlink === 'without -f' ? { readlink } : {});
      const root = await tempRoot('devkit-launcher-resolve-');
      await writeFile(path.join(root, 'release'), '');
      await symlink(path.join(root, 'release'), path.join(root, 'middle'));
      await symlink('middle', path.join(root, 'current'));
      const resolved = await runProcess(
        ['bash', '-c', `${await block()}\ndevkit_resolve_path current`],
        root,
        { environment: environmentOn(bin) },
      );
      expect(resolved).toMatchObject({ exitCode: 0, stderr: '' });
      expect(resolved.stdout.trim()).toBe(await realpath(path.join(root, 'release')));
      /* The control: this readlink really is the one that refuses -f. */
      const probe = await runProcess(['bash', '-c', 'readlink -f /'], root, {
        environment: environmentOn(bin),
      });
      expect(probe.exitCode === 0).toBe(readlink === 'with -f');
    });
});
