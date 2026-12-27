import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../test/fixtures/until.ts';
import type { BatchLandCheckSpec } from '../src/batch-land/checks.ts';
import { BatchLandReportSchema } from '../src/batch-land/contract.ts';
import { landPreparedBatch } from '../src/batch-land/land.ts';
import {
  acquireBatchLandLock,
  resolveDefaultBatchLandLockDir,
} from '../src/batch-land/lock.ts';
import { prepareBatchLandManifest } from '../src/batch-land/prepare.ts';
import { expandWorkspaceDirectories } from '../src/batch-land/workspace.ts';
import { resolveAffectedWorkspaces } from '../src/batch-land/workspaces.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { CodedError } from '../src/coded-error.ts';
import {
  BATCH_LAND_CLI,
  QUALITY_CLI,
  writeBatchTree,
} from './fixtures/batch-land-helpers.ts';

const temp = temporaryRoots();

describe('batch-land exclusive checkout lock, workspaces and client-source-names integration', () => {
  test('exclusive checkout lock blocks concurrent subprocess with holder label, skips --check, queues --wait-ms, and keeps lock file inode', async () => {
    const work = await temp('batch-land-lock-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedA = path.join(work, 'staged-a');
    const stagedB = path.join(work, 'staged-b');
    const lockDir = path.join(work, 'locks');
    const readyFile = path.join(work, 'holder-ready.txt');
    const releaseFile = path.join(work, 'holder-release.txt');

    await writeBatchTree(checkoutRoot, {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    await writeBatchTree(stagedA, { 'src/a.ts': 'export const a = 2;\n' });
    await writeBatchTree(stagedB, { 'src/b.ts': 'export const b = 2;\n' });

    const manifestA = path.join(work, 'manifest-a.json');
    const manifestB = path.join(work, 'manifest-b.json');
    const prepA = await prepareBatchLandManifest({ checkoutRoot, stagedRoot: stagedA });
    const prepB = await prepareBatchLandManifest({ checkoutRoot, stagedRoot: stagedB });
    await writeFile(manifestA, `${JSON.stringify(prepA.manifest, null, 2)}\n`);
    await writeFile(manifestB, `${JSON.stringify(prepB.manifest, null, 2)}\n`);

    /* Check default lock dir resolution and invalid lock dir refusal. */
    expect(resolveDefaultBatchLandLockDir({ XDG_STATE_HOME: '/srv/state' })).toBe(
      '/srv/state/stitchdevkit/batch-land-locks',
    );
    expect(resolveDefaultBatchLandLockDir({})).toEndWith(
      path.join('.local', 'state', 'stitchdevkit', 'batch-land-locks'),
    );
    const badLockDirFile = path.join(work, 'not-a-dir');
    await writeFile(badLockDirFile, 'file');
    const badLock = await acquireBatchLandLock({
      realCheckoutRoot: checkoutRoot,
      options: { lockDir: badLockDirFile },
    });
    expect(badLock.ok).toBe(false);
    if (!badLock.ok) expect(badLock.code).toBe('lock-unavailable');

    /* Holder subprocess runs devkit land apply with a post-land check that waits on releaseFile. */
    const holdCheckSpec = JSON.stringify({
      name: 'hold-until-release',
      argv: [
        process.execPath,
        '-e',
        `const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(readyFile)},"ready"); const poll=()=>{ if(fs.existsSync(${JSON.stringify(releaseFile)})) process.exit(0); setTimeout(poll,25); }; poll();`,
      ],
      passPaths: 'none',
      timeoutMs: 30_000,
    });
    const holderChild = spawnUnderTest(
      [
        process.execPath,
        BATCH_LAND_CLI,
        'apply',
        '--checkout',
        checkoutRoot,
        '--staged',
        stagedA,
        '--manifest',
        manifestA,
        '--lock-dir',
        lockDir,
        '--label',
        'worker-alpha',
        '--post-land-check',
        holdCheckSpec,
        '--json',
      ],
      { cwd: work, stdout: 'pipe', stderr: 'pipe' },
    );

    try {
      await untilRead(
        async () => {
          try {
            await lstat(readyFile);
            return true;
          } catch {
            // tolerates: ready file is created once the holder enters its post-land check.
            return false;
          }
        },
        (ready) => ready,
        15_000,
        'lock holder entered post-land check',
      );

      /* Concurrent apply with --wait-ms 0 refuses immediately with locked + holder metadata. */
      const contended = await runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'apply',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedB,
          '--manifest',
          manifestB,
          '--lock-dir',
          lockDir,
          '--wait-ms',
          '0',
          '--json',
        ],
        work,
      );
      expect(contended.exitCode).toBe(1);
      const contendedReport = BatchLandReportSchema.parse(JSON.parse(contended.stdout));
      expect(contendedReport.status).toBe('locked');
      expect(contendedReport.refusals[0]?.code).toBe('locked');
      expect(contendedReport.lockHolder?.label).toBe('worker-alpha');
      expect(contendedReport.lockHolder?.pid).toBe(holderChild.pid);
      expect(await readFile(path.join(checkoutRoot, 'src/b.ts'), 'utf8')).toBe(
        'export const b = 1;\n',
      );

      /* In-process acquireBatchLandLock also reports locked + live holder metadata while contended. */
      const inProcContended = await acquireBatchLandLock({
        realCheckoutRoot: checkoutRoot,
        options: { lockDir, waitMs: 60 },
      });
      expect(inProcContended.ok).toBe(false);
      if (!inProcContended.ok) {
        expect(inProcContended.code).toBe('locked');
        expect(inProcContended.holder?.label).toBe('worker-alpha');
        expect(inProcContended.holderAlive).toBe(true);
      }

      /* Read-only --check succeeds without contending on the lock. */
      const checkWhileLocked = await runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'apply',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedB,
          '--manifest',
          manifestB,
          '--lock-dir',
          lockDir,
          '--check',
          '--json',
        ],
        work,
      );
      expect(checkWhileLocked.exitCode).toBe(0);
      expect(
        BatchLandReportSchema.parse(JSON.parse(checkWhileLocked.stdout)).status,
      ).toBe('checked');

      /* Second apply with --wait-ms 10000 waits until holder finishes, then lands cleanly. */
      const waitingPromise = runProcess(
        [
          process.execPath,
          BATCH_LAND_CLI,
          'apply',
          '--checkout',
          checkoutRoot,
          '--staged',
          stagedB,
          '--manifest',
          manifestB,
          '--lock-dir',
          lockDir,
          '--wait-ms',
          '10000',
          '--label',
          'worker-beta',
          '--json',
        ],
        work,
      );
      await writeFile(releaseFile, 'go\n');
      const [holderResult, waitedResult] = await Promise.all([
        collectProcess(holderChild),
        waitingPromise,
      ]);
      expect(holderResult.exitCode).toBe(0);
      expect(waitedResult.exitCode).toBe(0);
      expect(BatchLandReportSchema.parse(JSON.parse(waitedResult.stdout)).status).toBe(
        'ok',
      );
      expect(await readFile(path.join(checkoutRoot, 'src/a.ts'), 'utf8')).toBe(
        'export const a = 2;\n',
      );
      expect(await readFile(path.join(checkoutRoot, 'src/b.ts'), 'utf8')).toBe(
        'export const b = 2;\n',
      );

      /* Lock directory is 0o700 and lock file persists on disk at 0o600 (never unlinked). */
      expect((await lstat(lockDir)).mode & 0o777).toBe(0o700);
      const lockFiles = await readdir(lockDir);
      expect(lockFiles).toHaveLength(1);
      const onlyLockFile = lockFiles[0];
      expect(onlyLockFile).toBeDefined();
      if (onlyLockFile !== undefined) {
        expect((await lstat(path.join(lockDir, onlyLockFile))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await stopProcessGroup(holderChild);
    }
  });

  test('resolveAffectedWorkspaces computes transitive reverse dependents and warnPathPrefixes enforces segment boundaries', async () => {
    const work = await temp('batch-land-workspaces-');
    const checkoutRoot = path.join(work, 'checkout');
    const stagedRoot = path.join(work, 'staged');
    const lockDir = path.join(work, 'locks');

    await writeBatchTree(checkoutRoot, {
      'package.json': JSON.stringify({
        name: 'mono',
        workspaces: ['./packages/*', 'apps/*'],
      }),
      'tsconfig.json': '{}\n',
      'packages/core/package.json': JSON.stringify({ name: '@mono/core' }),
      'packages/core/tsconfig.json': '{}\n',
      'packages/core/src/index.ts': 'export const x = 1;\n',
      'packages/api/package.json': JSON.stringify({
        name: '@mono/api',
        dependencies: { '@mono/core': 'workspace:*' },
      }),
      'packages/api/tsconfig.json': '{}\n',
      'apps/web/package.json': JSON.stringify({
        name: '@mono/web',
        dependencies: { '@mono/api': 'workspace:*' },
      }),
      'apps/web/tsconfig.json': '{}\n',
      'packages/docs/package.json': JSON.stringify({ name: '@mono/docs' }),
      'apps/native/main.txt': 'v1\n',
      'apps/native-tools/cli.txt': 'v1\n',
    });

    const affected = await resolveAffectedWorkspaces({
      checkoutRoot,
      paths: ['packages/core/src/index.ts'],
    });
    expect(affected.rootHasTsconfig).toBe(true);
    expect(affected.packages).toEqual([
      {
        name: '@mono/web',
        directory: 'apps/web',
        hasTsconfig: true,
        reasons: ['dependent'],
      },
      {
        name: '@mono/api',
        directory: 'packages/api',
        hasTsconfig: true,
        reasons: ['dependent'],
      },
      {
        name: '@mono/core',
        directory: 'packages/core',
        hasTsconfig: true,
        reasons: ['direct'],
      },
    ]);

    await writeBatchTree(stagedRoot, {
      'apps/native/main.txt': 'v2\n',
      'apps/native-tools/cli.txt': 'v2\n',
    });
    const { manifest } = await prepareBatchLandManifest({ checkoutRoot, stagedRoot });
    const report = await landPreparedBatch({
      checkoutRoot,
      stagedRoot,
      manifest,
      check: true,
      warnPathPrefixes: ['./apps/native/'],
      lock: { lockDir },
    });
    expect(report.status).toBe('checked');
    expect(report.warnings).toEqual([
      {
        code: 'sensitive-path-prefix',
        path: 'apps/native/main.txt',
        detail: 'path "apps/native/main.txt" falls under sensitive prefix "apps/native"',
      },
    ]);
  });

  test('postLandChecks integrates end-to-end with devkit quality client-source-names and rolls back leaked private references', async () => {
    const work = await temp('batch-land-client-names-');
    const privateRoot = path.join(work, 'acme-app-dev');
    const clientRoot = path.join(work, 'acme-app');
    const stagedClean = path.join(work, 'staged-clean');
    const stagedLeaky = path.join(work, 'staged-leaky');
    const lockDir = path.join(work, 'locks');

    await writeBatchTree(privateRoot, {
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'acme/acme-app-dev',
          project: 'acme-app',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'acme/acme-app',
          policy: 'client-source',
          documentationRoot: 'docs',
        },
      }),
      'docs/backlog/inbox/2026-12-04-internal-plan.md': '# internal\n',
    });
    await writeBatchTree(clientRoot, {
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'acme/acme-app', project: 'acme-app' },
      }),
      'src/app.ts': 'export const title = "Clean v1";\n',
    });
    await writeBatchTree(stagedClean, {
      'src/app.ts': 'export const title = "Clean v2";\n',
    });
    await writeBatchTree(stagedLeaky, {
      'src/app.ts':
        'export const title = "See acme/acme-app-dev and 2026-12-04-internal-plan.md";\n',
    });

    const clientNamesCheck: BatchLandCheckSpec = {
      name: 'client-source-names',
      argv: [
        process.execPath,
        QUALITY_CLI,
        'client-source-names',
        '--root',
        privateRoot,
        '--source',
        clientRoot,
      ],
      passPaths: 'landed',
    };

    /* Clean batch passes client-source-names and lands. */
    const cleanPrepared = await prepareBatchLandManifest({
      checkoutRoot: clientRoot,
      stagedRoot: stagedClean,
    });
    const cleanReport = await landPreparedBatch({
      checkoutRoot: clientRoot,
      stagedRoot: stagedClean,
      manifest: cleanPrepared.manifest,
      lock: { lockDir },
      postLandChecks: [clientNamesCheck],
    });
    expect(cleanReport.status).toBe('ok');
    expect(await readFile(path.join(clientRoot, 'src/app.ts'), 'utf8')).toBe(
      'export const title = "Clean v2";\n',
    );

    /* Leaky batch fails client-source-names and rolls back the client file completely. */
    const leakyPrepared = await prepareBatchLandManifest({
      checkoutRoot: clientRoot,
      stagedRoot: stagedLeaky,
    });
    const leakyReport = await landPreparedBatch({
      checkoutRoot: clientRoot,
      stagedRoot: stagedLeaky,
      manifest: leakyPrepared.manifest,
      lock: { lockDir },
      postLandChecks: [clientNamesCheck],
    });
    expect(leakyReport.status).toBe('check-failed-rolled-back');
    expect(leakyReport.rollback?.complete).toBe(true);
    expect(leakyReport.checks?.[0]?.output).toContain('acme/acme-app-dev');
    expect(await readFile(path.join(clientRoot, 'src/app.ts'), 'utf8')).toBe(
      'export const title = "Clean v2";\n',
    );
  });

  test('expandWorkspaceDirectories enforces checkout containment and acquireBatchLandLock rejects non-finite or negative waitMs', async () => {
    const work = await temp('batch-land-containment-');
    const checkoutRoot = path.join(work, 'checkout');
    const outsideRoot = path.join(work, 'outside');

    await writeBatchTree(outsideRoot, {
      'package.json': JSON.stringify({ name: '@external/escaped' }),
      'sub/package.json': JSON.stringify({ name: '@external/escaped-sub' }),
    });
    await writeBatchTree(checkoutRoot, {
      'package.json': JSON.stringify({
        name: 'contained-mono',
        workspaces: [
          '../outside',
          '../outside/*',
          '/etc',
          '/*',
          '/etc/*',
          '.git',
          '.git/*',
          'packages\\win',
          'packages\0nul',
          'packages/*',
        ],
      }),
      '.git/hidden/package.json': JSON.stringify({ name: '@internal/git-hidden' }),
      'packages/core/package.json': JSON.stringify({ name: '@contained/core' }),
      'packages/core/src/index.ts': 'export const ok = true;\n',
    });

    const expanded = new Set<string>();
    await expandWorkspaceDirectories(
      checkoutRoot,
      [
        '../outside',
        '../outside/*',
        '/etc',
        '/*',
        '/etc/*',
        '.git',
        '.git/*',
        'packages\\win',
        'packages\0nul',
        'packages/*',
      ],
      expanded,
    );
    expect([...expanded]).toEqual(['packages/core']);

    const affected = await resolveAffectedWorkspaces({
      checkoutRoot,
      paths: ['packages/core/src/index.ts'],
    });
    expect(affected.packages.map((pkg) => pkg.name)).toEqual(['@contained/core']);

    /* Negative controls for acquireBatchLandLock: NaN, negative, fractional and infinite waitMs fail immediately without touching disk. */
    const untouchedLockDir = path.join(work, 'never-created-locks');
    for (const invalidWaitMs of [
      Number.NaN,
      -1,
      1.5,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      let caught: unknown;
      try {
        await acquireBatchLandLock({
          realCheckoutRoot: checkoutRoot,
          options: { lockDir: untouchedLockDir, waitMs: invalidWaitMs },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CodedError);
      if (caught instanceof CodedError) {
        expect(caught.code).toBe('invalid-lock-wait');
      }
    }
    await expect(lstat(untouchedLockDir)).rejects.toThrow();

    /* Symlink lock target is refused via O_NOFOLLOW with lock-unavailable. */
    const symlinkLockDir = path.join(work, 'symlink-locks');
    await mkdir(symlinkLockDir, { recursive: true });
    const realTarget = path.join(work, 'decoy.txt');
    await writeFile(realTarget, 'decoy');
    await symlink(
      realTarget,
      path.join(symlinkLockDir, `${sha256Hex(checkoutRoot)}.lock`),
    );
    const symlinkLock = await acquireBatchLandLock({
      realCheckoutRoot: checkoutRoot,
      options: { lockDir: symlinkLockDir },
    });
    expect(symlinkLock.ok).toBe(false);
    if (!symlinkLock.ok) expect(symlinkLock.code).toBe('lock-unavailable');
  });
});
