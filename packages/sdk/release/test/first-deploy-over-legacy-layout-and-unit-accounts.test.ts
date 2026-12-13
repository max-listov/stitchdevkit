import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { SystemdManagedPolicySchema } from '../src/contract/systemd-policy.ts';
import { getActiveReleaseSha } from '../src/engine/layout.ts';
import { assertNodeDirectoriesReachable } from '../src/engine/node-directory-reach.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { fetchReleaseSource } from '../src/engine/stages/fetch-source.ts';
import { inspectManagedApplicationFirstHost } from '../src/managed-application/managed-application-first-host.ts';
import { prepareFirstHostNode } from '../src/node/first-host-prepare.ts';
import { auditFirstHostRuntimeLayout } from '../src/node/first-host-runtime-layout.ts';
import { readTrustedLineageAnchor } from '../src/product/production-lineage.ts';
import {
  createExactSourceBundle,
  resolveActiveProductionSha,
  resolveLocalProductionIdentity,
  resolveProductionIdentity,
  shouldShipFullSourceBundle,
} from '../src/transports/repository.ts';
import { resolveReleaseSource } from '../src/transports/snapshot.ts';
import {
  boundManagedApplicationRelease,
  boundReleaseProject,
} from './fixtures/bound-release-project.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const POLICY = SystemdManagedPolicySchema.parse({
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 64,
  oomPolicy: 'stop',
  killMode: 'mixed',
  restart: { condition: 'on-failure', delayMs: 1_000 },
});

async function createOpenSshStandInExecutable(root: string): Promise<string> {
  const executable = path.join(root, 'ssh');
  await writeFile(executable, openSshStandIn('shift\nexec /usr/bin/bash -c "$*"'));
  await chmod(executable, 0o755);
  return executable;
}

describe('first deploy over legacy layout and systemd unit accounts', () => {
  test('refuses missing systemd User=/Group= at admission before prepare/migrate/activate even without nodeDirectories', async () => {
    const fixture = await createReleaseFixture();
    const projectWithAccount = (user: string, group: string) =>
      boundReleaseProject({
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        processSupervisor: createSystemdSupervisor({
          processes: {
            'fixture-api': {
              unit: 'fixture-api.service',
              boot: {
                launcher: '/usr/bin/bun',
                user,
                group,
                policy: POLICY,
                probe: { kind: 'application-state', timeoutMs: 1_000 },
              },
            },
          },
        }),
      });

    /* Negative controls: unknown user and unknown group without nodeDirectories are refused. */
    const missingUserProject = projectWithAccount('nonexistent-devkit-unit-user', 'root');
    expect(missingUserProject.nodeDirectoryGrants).toBeUndefined();
    await expect(assertNodeDirectoriesReachable(missingUserProject)).rejects.toThrow(
      /node-directory-account-unknown:.*user nonexistent-devkit-unit-user/,
    );

    const missingGroupProject = projectWithAccount(
      'root',
      'nonexistent-devkit-unit-group',
    );
    await expect(assertNodeDirectoriesReachable(missingGroupProject)).rejects.toThrow(
      /node-directory-account-unknown:.*group nonexistent-devkit-unit-group/,
    );

    /* Negative control: scheduled systemd unit with unknown account is refused too. */
    const missingScheduledUser = {
      processSupervisor: createSystemdSupervisor({
        processes: {
          'fixture-api': {
            unit: 'fixture-api.service',
            boot: {
              launcher: '/usr/bin/bun',
              user: 'root',
              group: 'root',
              policy: POLICY,
              probe: { kind: 'application-state', timeoutMs: 1_000 },
            },
          },
        },
        schedules: {
          'fixture-tick': {
            unit: 'fixture-tick.service',
            launcher: '/usr/bin/bun',
            entrypoint: 'build-output',
            user: 'nonexistent-devkit-schedule-user',
            group: 'root',
            memoryMb: 128,
            cpuPercent: 50,
            run: { schedule: { everyMs: 60_000 }, timeoutMs: 10_000 },
          },
        },
      }),
      nodeDirectoryGrants: undefined,
    };
    await expect(assertNodeDirectoriesReachable(missingScheduledUser)).rejects.toThrow(
      /node-directory-account-unknown:.*user nonexistent-devkit-schedule-user/,
    );

    /* Engine admission refuses BEFORE prepare creates any release worktree or migrate runs. */
    const migrateMarker = path.join(fixture.root, 'migrate-ran');
    const gatedProject = {
      ...missingUserProject,
      database: {
        ...fixture.project.database,
        provider: 'fixture-database',
        async preflight() {},
        async migrate() {
          await writeFile(migrateMarker, 'ran\n');
        },
      },
    };
    await expect(
      runRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          command: 'auto',
          project: gatedProject,
        }),
      ),
    ).rejects.toThrow(/node-directory-account-unknown:.*nonexistent-devkit-unit-user/);
    expect(await Bun.file(migrateMarker).exists()).toBe(false);
    const releaseDirs = await readdir(path.join(fixture.runtimeRoot, 'releases')).catch(
      () => [],
    );
    expect(releaseDirs).toEqual([]);

    /* Positive control: an existing account (root:root) passes admission. */
    const validProject = projectWithAccount('root', 'root');
    expect(await assertNodeDirectoriesReachable(validProject)).toBeUndefined();
  });

  test('diagnoses legacy non-40-char current symlink with actionable message instead of raw Zod error', async () => {
    const root = await tempRoot('devkit-legacy-current-');
    const ssh = await createOpenSshStandInExecutable(root);
    const fixture = await createReleaseFixture();
    const runtimeRoot = path.join(root, 'runtime');
    const legacyDir = path.join(runtimeRoot, 'releases', 'a5bcdc4');
    await mkdir(legacyDir, { recursive: true });
    await symlink('releases/a5bcdc4', path.join(runtimeRoot, 'current'));

    const config = defineReleaseDeployConfig({
      project: { ...fixture.project, runtimeRoot, sshHost: 'loopback-host' },
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(root, 'artifacts'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/runner.ts'),
    });

    /* Negative controls across remote SSH, local reader, engine layout and lineage helper. */
    for (const attempt of [
      () => resolveProductionIdentity(config, ssh),
      () => resolveActiveProductionSha(config, ssh),
      () => resolveLocalProductionIdentity(config),
      () =>
        getActiveReleaseSha({
          currentLink: path.join(runtimeRoot, 'current'),
          releasesRoot: path.join(runtimeRoot, 'releases'),
        }),
      () => readTrustedLineageAnchor(runtimeRoot, 'a5bcdc4'),
    ]) {
      const rejection = await attempt().then(
        () => null,
        (error: unknown) => error,
      );
      expect(rejection).toBeInstanceOf(Error);
      const message = rejection instanceof Error ? rejection.message : String(rejection);
      expect(message).toContain('legacy-current-release-link');
      expect(message).toContain('a5bcdc4');
      expect(message).not.toContain('must match pattern');
    }

    /* Positive control: a valid 40-char DevKit current symlink resolves cleanly. */
    const validSha = 'a'.repeat(40);
    const validDir = path.join(runtimeRoot, 'releases', validSha);
    await mkdir(validDir, { recursive: true });
    await rm(path.join(runtimeRoot, 'current'));
    await symlink(`releases/${validSha}`, path.join(runtimeRoot, 'current'));

    expect(
      await getActiveReleaseSha({
        currentLink: path.join(runtimeRoot, 'current'),
        releasesRoot: path.join(runtimeRoot, 'releases'),
      }),
    ).toBe(validSha);
    expect(await resolveActiveProductionSha(config, ssh)).toBe(validSha);
    expect(await resolveLocalProductionIdentity(config)).toEqual({
      runtimeSha: validSha,
      lineageAnchorSha: validSha,
    });
    expect(await resolveProductionIdentity(config, ssh)).toEqual({
      runtimeSha: validSha,
      lineageAnchorSha: validSha,
    });
  });

  test('first-host explicitly reports legacy current symlink and non-DevKit releases/ entries before deploy', async () => {
    const root = await tempRoot('devkit-first-host-legacy-');
    const fixture = await createReleaseFixture();
    const runtimeRoot = path.join(root, 'runtime');
    const repositoryRoot = path.join(root, 'repo.git');
    const environmentFile = path.join(root, 'env');
    await writeFile(environmentFile, 'NODE_ENV=production\n', { mode: 0o600 });

    const release = boundManagedApplicationRelease({
      application: {
        schema: 'managed-application-release/v1',
        id: 'sample-app',
        packageRoot: '.',
        entrypoint: 'build-output',
        inputs: ['scripts/**'],
        databaseInputs: ['migrations/**'],
        outputs: ['build-output'],
        scripts: {
          check: 'check',
          test: 'test',
          lifecycle: 'test:lifecycle',
          build: 'build',
        },
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        stateRootEnvironment: ['RUNTIME_DATA_ROOT'],
        shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
        routes: [],
        runtime: {
          runtimeRoot,
          environmentFile,
          launcher: process.execPath,
          user: 'root',
          group: 'root',
        },
      },
      project: {
        ...fixture.project,
        repositoryRoot,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      readiness: { async verify() {} },
    });

    await prepareFirstHostNode({ project: release.project });

    /* Positive control: clean first-host runtime root passes without legacy conflicts. */
    const cleanReadiness = await inspectManagedApplicationFirstHost({ release });
    expect(
      cleanReadiness.checks.find((check) => check.id === 'runtime-root')?.status,
    ).toBe('ready');

    /* Negative control 1: legacy 7-char current symlink + legacy releases/a5bcdc4 directory. */
    const legacySevenChar = path.join(runtimeRoot, 'releases', 'a5bcdc4');
    await mkdir(legacySevenChar, { recursive: true });
    await symlink('releases/a5bcdc4', path.join(runtimeRoot, 'current'));

    const withLegacyCurrent = await inspectManagedApplicationFirstHost({ release });
    expect(withLegacyCurrent.status).toBe('conflicting');
    const currentConflict = withLegacyCurrent.checks.find(
      (check) => check.id === 'runtime-root',
    );
    expect(currentConflict?.status).toBe('conflicting');
    expect(currentConflict?.detail).toContain('legacy-current-release-link');
    expect(currentConflict?.detail).toContain('legacy-releases-layout');
    expect(currentConflict?.detail).toContain('a5bcdc4');
    expect(currentConflict?.remediation).toContain('Archive or remove');

    /* Negative control 2: no current, but foreign entry and 40-char dir without .release.json. */
    await rm(path.join(runtimeRoot, 'current'));
    await rm(legacySevenChar, { recursive: true });
    const foreignDir = path.join(runtimeRoot, 'releases', 'legacy-release');
    const unmanifestedSha = 'c'.repeat(40);
    const unmanifestedDir = path.join(runtimeRoot, 'releases', unmanifestedSha);
    await mkdir(foreignDir, { recursive: true });
    await mkdir(unmanifestedDir, { recursive: true });

    const withForeignReleases = await inspectManagedApplicationFirstHost({ release });
    expect(withForeignReleases.status).toBe('conflicting');
    const releasesConflict = withForeignReleases.checks.find(
      (check) => check.id === 'runtime-root',
    );
    expect(releasesConflict?.status).toBe('conflicting');
    expect(releasesConflict?.detail).toContain('legacy-release');
    expect(releasesConflict?.detail).toContain(unmanifestedSha);
    expect(releasesConflict?.detail).toContain('.release.json');

    /* Positive control: removing foreign entries and adding .release.json restores ready state. */
    await rm(foreignDir, { recursive: true });
    await writeFile(
      path.join(unmanifestedDir, '.release.json'),
      JSON.stringify({ sha: unmanifestedSha }),
    );
    await symlink(`releases/${unmanifestedSha}`, path.join(runtimeRoot, 'current'));

    expect((await auditFirstHostRuntimeLayout(runtimeRoot)).issues).toEqual([]);
    const restoredReadiness = await inspectManagedApplicationFirstHost({ release });
    expect(
      restoredReadiness.checks.find((check) => check.id === 'runtime-root')?.status,
    ).toBe('ready');
  });

  test('ships a full source.bundle when target bare repo.git is empty and incremental once populated', async () => {
    const root = await tempRoot('devkit-empty-repo-bundle-');
    const ssh = await createOpenSshStandInExecutable(root);
    const fixture = await createReleaseFixture();
    const emptyRepo = path.join(root, 'empty-repo.git');
    const runtimeRoot = path.join(root, 'runtime');

    /* Create a second commit so HEAD^ exists and an incremental bundle would fail on an empty repo. */
    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'v2\n');
    await git(fixture.publisherRoot, 'add', 'second.txt');
    await git(fixture.publisherRoot, 'commit', '-m', 'second commit');
    const parentSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD^');
    const headSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    const project = boundReleaseProject({
      ...fixture.project,
      runtimeRoot,
      repositoryRoot: emptyRepo,
      sshHost: 'loopback-host',
    });
    const config = defineReleaseDeployConfig({
      project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(root, 'artifacts'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/runner.ts'),
    });
    await mkdir(config.artifactRoot, { recursive: true });
    await prepareFirstHostNode({ project });

    /* Negative control: an incremental bundle against parentSha fails git bundle verify in empty repo.git. */
    const incrementalBundle = await createExactSourceBundle(config, headSha, parentSha);
    await expect(
      fetchReleaseSource({
        project,
        sha: headSha,
        sourceBundle: incrementalBundle,
        snapshotBase: null,
        snapshotParent: null,
      }),
    ).rejects.toThrow();

    /* Positive control 1: dirty/snapshot first deploy (activeSha=null) creates a full bundle accepted by empty repo.git. */
    await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'v2-dirty\n');
    const dirtySource = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    expect(dirtySource.snapshotBase).toBe(headSha);
    expect(dirtySource.snapshotParent).toBe(headSha);
    const snapshotBundle = await createExactSourceBundle(config, dirtySource.sha, null, {
      baseSha: dirtySource.snapshotBase ?? headSha,
      parentSha: dirtySource.snapshotParent ?? headSha,
    });
    await fetchReleaseSource({
      project,
      sha: dirtySource.sha,
      sourceBundle: snapshotBundle,
      snapshotBase: dirtySource.snapshotBase,
      snapshotParent: dirtySource.snapshotParent,
    });
    expect(
      await git(emptyRepo, 'rev-parse', `refs/devkit/snapshots/${dirtySource.sha}`),
    ).toBe(dirtySource.sha);

    /* Positive control 2: a fresh empty bare repo with activeSha set detects emptiness over both local & SSH and ships full bundle. */
    const secondEmptyRepo = path.join(root, 'second-empty-repo.git');
    const secondProject = boundReleaseProject({
      ...project,
      repositoryRoot: secondEmptyRepo,
    });
    const secondConfig = { ...config, project: secondProject };
    await prepareFirstHostNode({ project: secondProject });

    expect(
      await shouldShipFullSourceBundle({
        config: secondConfig,
        mode: 'local',
        sha: headSha,
        activeSha: parentSha,
      }),
    ).toBe(true);
    expect(
      await shouldShipFullSourceBundle({
        config: secondConfig,
        mode: 'direct',
        sha: headSha,
        activeSha: parentSha,
        ssh,
      }),
    ).toBe(true);

    const fullBundle = await createExactSourceBundle(
      secondConfig,
      headSha,
      parentSha,
      null,
      { fullBundle: true },
    );
    await fetchReleaseSource({
      project: secondProject,
      sha: headSha,
      sourceBundle: fullBundle,
      snapshotBase: null,
      snapshotParent: null,
    });
    expect(await git(secondEmptyRepo, 'rev-parse', `refs/heads/${project.branch}`)).toBe(
      headSha,
    );

    /* Once repo.git holds parentSha, both local and SSH switch back to incremental bundles. */
    expect(
      await shouldShipFullSourceBundle({
        config: secondConfig,
        mode: 'local',
        sha: headSha,
        activeSha: parentSha,
      }),
    ).toBe(false);
    expect(
      await shouldShipFullSourceBundle({
        config: secondConfig,
        mode: 'direct',
        sha: headSha,
        activeSha: parentSha,
        ssh,
      }),
    ).toBe(false);
  });
});
