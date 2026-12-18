import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { runRelease } from '../src/engine/release.ts';
import { SYSTEMD_UNIT_ARTIFACT_DIRECTORY } from '../src/supervisor/systemd-boot-binding.ts';
import { standbySystemdUnit } from '../src/supervisor/systemd-standby-names.ts';
import { threeReleases } from './fixtures/three-releases.ts';
import { createReleaseFixture } from './project-fixture.ts';

const UNIT_FRAGMENT_SHA = 'a'.repeat(64);
const TIMER_FRAGMENT_SHA = 'b'.repeat(64);
const POLICY_SHA = 'c'.repeat(64);
const LEGACY_NAMESPACE = 'legacy-cb980552199569d85f6c663c';

/**
 * Seals a historical `runtime-manifest/v1` whose journal namespace uses a retired prefix
 * rejected by `ProductionRuntimeManifestSchema`, along with the systemd unit artifacts that
 * version of the engine wrote under `.release/systemd/`.
 */
async function writeLegacySystemdArtifacts(input: {
  releaseRoot: string;
  projectId: string;
  sha: string;
  unit: string;
  timer?: string;
  includeJournal?: boolean;
}): Promise<void> {
  const manifest = {
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: input.projectId,
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: input.sha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        id: input.projectId,
        lifecycle: input.timer ? 'scheduled' : 'continuous',
        criticality: 'critical',
        probes: [],
        resourceBudget: { memoryMb: 200, cpuPercent: 100 },
        kind: 'systemd',
        unit: input.unit,
        operator: input.timer
          ? {
              app: input.projectId,
              process: input.projectId,
              log: { kind: 'journal', namespace: LEGACY_NAMESPACE },
              schedule: {
                timer: input.timer,
                unitFragmentSha256: UNIT_FRAGMENT_SHA,
                timerFragmentSha256: TIMER_FRAGMENT_SHA,
              },
            }
          : {
              app: input.projectId,
              process: input.projectId,
              log: { kind: 'journal', namespace: LEGACY_NAMESPACE },
              boot: {
                unitFragmentSha256: UNIT_FRAGMENT_SHA,
                executable: 'dist/index.js',
                cwd: '.',
                environmentFile: `runtime/systemd/${input.projectId}.environment`,
                ...(input.includeJournal
                  ? {
                      logLifecycle: {
                        schema: 'managed-log-lifecycle-evidence/v1',
                        status: 'ready',
                        authority: 'systemd-journal-namespace',
                        namespace: LEGACY_NAMESPACE,
                        policySha256: POLICY_SHA,
                        desired: {
                          schema: 'managed-log-lifecycle/v1',
                          authority: 'systemd-journal-namespace',
                          maxUseBytes: 268_435_456,
                          maxRetentionSec: 1_209_600,
                          retainedGenerations: 8,
                          compression: true,
                        },
                        effective: null,
                        reason: null,
                      },
                    }
                  : {}),
                probe: { kind: 'application-state', timeoutMs: 30_000 },
              },
            },
      },
    ],
    routes: [],
  };
  /* Proves the fixture truly exercises the legacy path rejected by the strict schema. */
  expect(ProductionRuntimeManifestSchema.safeParse(manifest).success).toBe(false);
  const systemdDir = path.join(input.releaseRoot, SYSTEMD_UNIT_ARTIFACT_DIRECTORY);
  await mkdir(systemdDir, { recursive: true });
  await writeFile(
    path.join(input.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(path.join(systemdDir, input.unit), '[Unit]\nDescription=legacy\n');
  if (input.timer) {
    await writeFile(path.join(systemdDir, input.timer), '[Timer]\nOnCalendar=daily\n');
  } else {
    const standby = standbySystemdUnit(input.unit);
    await writeFile(path.join(systemdDir, standby), '[Unit]\nDescription=standby\n');
    if (input.includeJournal) {
      await writeFile(
        path.join(systemdDir, `${input.unit}.journal.conf`),
        '[Journal]\nSystemMaxUse=256M\n',
      );
      await writeFile(
        path.join(systemdDir, `${standby}.journal.conf`),
        '[Journal]\nSystemMaxUse=256M\n',
      );
    }
  }
}

/** Three releases on a project keeping two generations, so the oldest leaves during rollback cleanup. */
async function threeReleasesKeepingTwo() {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  const first = ReleaseOptionsSchema.parse(fixture.options);
  await runRelease(first);
  const pushNext = async (name: string) => {
    await Bun.write(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
    for (const args of [
      ['add', `${name}.txt`],
      ['commit', '-m', name],
      ['push', 'origin', 'main'],
    ]) {
      await runStageCommand({
        command: 'git',
        args,
        cwd: fixture.publisherRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    }
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    await runRelease(ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha }));
    return sha;
  };
  const second = await pushNext('second');
  const serving = await pushNext('third');
  const layout = createReleaseLayout(first);
  const root = (sha: string) => createReleaseLayout({ ...first, sha }).releaseRoot;
  const releases = async () => (await readdir(layout.releasesRoot)).sort();
  return { first, second, serving, layout, root, releases };
}

describe('cleanup and rollback on historical runtime-manifest/v1 with legacy journal namespaces', () => {
  test('removes a historical release carrying .release/systemd unit and journal artifacts without false registered-unsafe', async () => {
    const { first, serving, root, releases, trash, cleanup } = await threeReleases();
    await writeLegacySystemdArtifacts({
      releaseRoot: root(first.sha),
      projectId: first.project.id,
      sha: first.sha,
      unit: `${first.project.id}.service`,
      includeJournal: true,
    });

    const report = await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(report.candidates.find((one) => one.sha === first.sha)).toMatchObject({
      classification: 'registered-clean',
      outcome: 'removed',
    });
    expect(await trash()).toEqual([]);
  }, 60_000);

  test('removes a historical scheduled release carrying service and timer artifacts with a legacy namespace', async () => {
    const { first, serving, root, releases, trash, cleanup } = await threeReleases();
    await writeLegacySystemdArtifacts({
      releaseRoot: root(first.sha),
      projectId: first.project.id,
      sha: first.sha,
      unit: `${first.project.id}.service`,
      timer: `${first.project.id}.timer`,
    });

    const report = await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(report.candidates.find((one) => one.sha === first.sha)).toMatchObject({
      classification: 'registered-clean',
      outcome: 'removed',
    });
    expect(await trash()).toEqual([]);
  }, 60_000);

  test('negative controls: still refuses foreign untracked files at the release root or under .release/systemd/', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    await writeLegacySystemdArtifacts({
      releaseRoot: root(first.sha),
      projectId: first.project.id,
      sha: first.sha,
      unit: `${first.project.id}.service`,
      includeJournal: true,
    });
    await writeFile(
      path.join(root(first.sha), SYSTEMD_UNIT_ARTIFACT_DIRECTORY, 'other.service'),
      '[Unit]\nDescription=foreign\n',
    );
    await writeFile(path.join(root(first.sha), 'somebody-only-copy.sql'), 'data\n');

    await expect(cleanup()).rejects.toThrow(
      /Release cleanup partial: .*(\.release\/systemd\/other\.service|somebody-only-copy\.sql)/,
    );
    expect(await releases()).toContain(first.sha);
  }, 60_000);

  test('rollback succeeds without false manual-required when cleaning up a retained release with a legacy runtime-manifest/v1', async () => {
    const { first, second, serving, layout, root, releases } =
      await threeReleasesKeepingTwo();
    await writeLegacySystemdArtifacts({
      releaseRoot: root(first.sha),
      projectId: first.project.id,
      sha: first.sha,
      unit: `${first.project.id}.service`,
      includeJournal: true,
    });

    const rollbackOptions = ReleaseOptionsSchema.parse({
      ...first,
      command: 'rollback',
      sha: second,
      plan: undefined,
      expectedCurrent: serving,
    });
    const rollbackLayout = createReleaseLayout(rollbackOptions);

    await runRelease(rollbackOptions);

    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(rollbackLayout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.recovery).toBe('not-needed');
    expect(attempt.cleanup?.removedReleases).toBe(1);
    expect(
      attempt.cleanup?.candidates.find((one) => one.sha === first.sha),
    ).toMatchObject({
      classification: 'registered-clean',
      outcome: 'removed',
    });
    expect(await releases()).toEqual([second, serving].sort());
    expect(path.basename(await readlink(layout.currentLink))).toBe(second);
  }, 120_000);

  test('negative control: rollback still refuses cleanup when the historical release carries a foreign untracked file', async () => {
    const { first, second, serving, root, releases } = await threeReleasesKeepingTwo();
    await writeLegacySystemdArtifacts({
      releaseRoot: root(first.sha),
      projectId: first.project.id,
      sha: first.sha,
      unit: `${first.project.id}.service`,
      includeJournal: true,
    });
    await writeFile(path.join(root(first.sha), 'somebody-only-copy.sql'), 'data\n');
    const rollbackOptions = ReleaseOptionsSchema.parse({
      ...first,
      command: 'rollback',
      sha: second,
      plan: undefined,
      expectedCurrent: serving,
    });
    const rollbackLayout = createReleaseLayout(rollbackOptions);

    await expect(runRelease(rollbackOptions)).rejects.toThrow(
      /Release cleanup partial: .*somebody-only-copy\.sql/,
    );
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(rollbackLayout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('cleanup');
    expect(await releases()).toContain(first.sha);
  }, 120_000);
});
