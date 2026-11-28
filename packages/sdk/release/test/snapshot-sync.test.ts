import { describe, expect, test } from 'bun:test';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { createExactSourceBundle } from '../src/transports/repository.ts';
import { type ReleaseSource, resolveReleaseSource } from '../src/transports/snapshot.ts';
import {
  createReleaseFixture,
  fixtureReleasePlan,
  prepareDeclaredReleaseRoot,
} from './project-fixture.ts';

function snapshotOptions(
  base: ReleaseOptions,
  source: ReleaseSource,
  bundle: string,
): ReleaseOptions {
  if (source.snapshotBase === null || source.snapshotParent === null) {
    throw new Error('Fixture did not create a snapshot');
  }
  return ReleaseOptionsSchema.parse({
    ...base,
    command: 'auto',
    sha: source.sha,
    sourceBundle: bundle,
    plan: fixtureReleasePlan,
    snapshotBase: source.snapshotBase,
    snapshotParent: source.snapshotParent,
  });
}

async function makeActive(options: ReleaseOptions): Promise<void> {
  const layout = createReleaseLayout(options);
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  await rm(layout.currentLink, { force: true });
  await symlink(
    path.relative(layout.runtimeRoot, layout.releaseRoot),
    layout.currentLink,
  );
}

describe('snapshot source sync', () => {
  test('imports first, linear and divergent snapshots with exact trusted parents', async () => {
    const fixture = await createReleaseFixture();
    const config = defineReleaseDeployConfig({
      project: fixture.project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(fixture.root, 'artifacts'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/runner.ts'),
    });
    await mkdir(config.artifactRoot, { recursive: true });

    /* A non-root branch base proves the bundle's narrow exclusion boundary. */
    await Bun.write(path.join(fixture.publisherRoot, 'source.txt'), 'base');
    await runStageCommand({
      command: 'git',
      args: ['add', 'source.txt'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'snapshot base'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['push', 'origin', 'main'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const branchBase = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    await Bun.write(path.join(fixture.publisherRoot, 'source.txt'), 'one');
    const first = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: null,
    });
    const firstBundle = await createExactSourceBundle(config, first.sha, null, {
      baseSha: branchBase,
      parentSha: branchBase,
    });
    const firstOptions = snapshotOptions(fixture.options, first, firstBundle);
    await syncSource(firstOptions);
    expect(
      await git(
        fixture.repositoryRoot,
        'rev-parse',
        `refs/devkit/snapshots/${first.sha}`,
      ),
    ).toBe(first.sha);
    await makeActive(firstOptions);

    await Bun.write(path.join(fixture.publisherRoot, 'source.txt'), 'two');
    const second = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: first.sha,
    });
    const secondBundle = await createExactSourceBundle(config, second.sha, first.sha, {
      baseSha: branchBase,
      parentSha: first.sha,
    });
    const secondOptions = snapshotOptions(fixture.options, second, secondBundle);
    await syncSource(secondOptions);
    expect(await git(fixture.repositoryRoot, 'rev-parse', `${second.sha}^`)).toBe(
      first.sha,
    );
    await makeActive(secondOptions);

    await runStageCommand({
      command: 'git',
      args: ['commit', '--allow-empty', '-m', 'branch advanced independently'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const advancedBranch = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    await Bun.write(path.join(fixture.publisherRoot, 'source.txt'), 'three');
    const third = await resolveReleaseSource(config, {
      dirty: true,
      activeProductionSha: second.sha,
    });
    const thirdBundle = await createExactSourceBundle(config, third.sha, second.sha, {
      baseSha: advancedBranch,
      parentSha: second.sha,
    });
    const thirdOptions = snapshotOptions(fixture.options, third, thirdBundle);
    await syncSource(thirdOptions);
    expect(
      await git(fixture.repositoryRoot, 'rev-list', '--parents', '-n', '1', third.sha),
    ).toBe(`${third.sha} ${second.sha} ${advancedBranch}`);
  });

  test('requires snapshot base and parent provenance as one pair', async () => {
    const fixture = await createReleaseFixture();
    expect(
      ReleaseOptionsSchema.safeParse({
        ...fixture.options,
        snapshotBase: fixture.sha,
      }).success,
    ).toBeFalse();
  });
});
