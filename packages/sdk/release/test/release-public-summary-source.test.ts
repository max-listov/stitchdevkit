import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import { deployProject } from '../src/runner/auto-deploy.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import { readReleasePublicSummary } from '../src/transports/release-public-summary.ts';
import { resolveReleaseSource } from '../src/transports/snapshot.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';
import {
  PRIVATE_SUMMARY_CONTROL,
  PUBLIC_SUMMARY,
  publicSummaryFixture,
} from './fixtures/public-summary.ts';

test('replacement refs cannot change a public summary bound to the original commit', async () => {
  const fixture = await publicSummaryFixture();
  const replacement = await git(fixture.projectRoot, 'rev-parse', 'HEAD');
  await git(fixture.projectRoot, 'replace', fixture.sha, replacement);
  expect(await git(fixture.projectRoot, 'show', '-s', '--format=%s', fixture.sha)).toBe(
    PRIVATE_SUMMARY_CONTROL,
  );
  expect(await readReleasePublicSummary(fixture)).toEqual({
    status: 'available',
    text: PUBLIC_SUMMARY,
    source: { kind: 'commit-subject', sha: fixture.sha },
  });
});

test('a blob body cannot be mistaken for a commit subject', async () => {
  const fixture = await publicSummaryFixture();
  const file = path.join(fixture.root, 'private-blob');
  await writeFile(file, `${PRIVATE_SUMMARY_CONTROL}\n`);
  const sha = await git(fixture.projectRoot, 'hash-object', '-w', file);
  expect(await git(fixture.projectRoot, 'show', '--no-patch', '--format=%s', sha)).toBe(
    PRIVATE_SUMMARY_CONTROL,
  );
  expect(await readReleasePublicSummary({ ...fixture, sha })).toEqual({
    status: 'unavailable',
    reason: 'source-unavailable',
  });
});

test('dirty source and a rollback to a published snapshot never expose a machine subject', async () => {
  const fixture = await publicSummaryFixture();
  await writeFile(path.join(fixture.projectRoot, 'dirty.txt'), 'uncommitted source');
  const source = await resolveReleaseSource(fixture.config, {
    dirty: true,
    activeProductionSha: null,
  });
  expect(source.snapshotBase).not.toBeNull();
  expect(
    await git(fixture.projectRoot, 'show', '-s', '--format=%s', source.sha),
  ).toStartWith('devkit snapshot of ');
  expect(await readReleasePublicSummary({ ...fixture, sha: source.sha })).toEqual({
    status: 'unavailable',
    reason: 'synthetic-source',
  });
  const ref = `refs/devkit/snapshots/${source.sha}`;
  await git(fixture.projectRoot, 'push', 'origin', `${source.sha}:${ref}`);
  await git(fixture.projectRoot, 'update-ref', '-d', ref);
  expect(
    await readReleasePublicSummary({ ...fixture, sha: source.sha, command: 'rollback' }),
  ).toEqual({ status: 'unavailable', reason: 'synthetic-source' });
  expect(
    await readReleasePublicSummary({ ...fixture, sha: source.sha, snapshot: true }),
  ).toEqual({ status: 'unavailable', reason: 'synthetic-source' });
  expect(
    (await readReleasePublicSummary({ ...fixture, command: 'rollback' })).status,
  ).toBe('available');
  await git(
    fixture.projectRoot,
    'remote',
    'set-url',
    'origin',
    path.join(fixture.root, 'no-origin'),
  );
  expect(await readReleasePublicSummary({ ...fixture, command: 'rollback' })).toEqual({
    status: 'unavailable',
    reason: 'source-unavailable',
  });
});

test('a failed dirty release retains its correlated source instead of borrowing HEAD', async () => {
  const fixture = await createLoopbackDeployFixture({ failGate: true });
  await writeFile(path.join(fixture.projectRoot, 'dirty.txt'), 'a failing snapshot');
  const invocationId = randomUUID();
  try {
    await deployProject(
      fixture.config,
      {
        mode: 'direct',
        dirty: true,
        invocationId,
        forceFull: true,
        repairHistory: false,
        json: true,
      },
      fixture.executables,
    );
    throw new Error('negative control unexpectedly accepted');
  } catch (error) {
    if (!(error instanceof ReleaseInvocationFailure)) throw error;
    const outcome = error.outcome;
    if (!outcome) throw new Error('correlated failed outcome is missing');
    const sha = error.sourceShaFor(invocationId);
    expect(sha).not.toBeNull();
    expect(sha).not.toBe(await git(fixture.projectRoot, 'rev-parse', 'HEAD'));
    expect(error.sourceShaFor(randomUUID())).toBeNull();
    const result = failedReleaseResult({
      command: 'deploy',
      sha: sha ?? '',
      transport: 'direct',
      startedAt: new Date(),
      error,
      invocationId,
    });
    expect(result.attemptId).toBe(outcome.attempt.attemptId);
    expect(result.sha).toBe(outcome.attempt.sha);
    const config = {
      ...fixture.config,
      releaseTransition: {
        stateDirectory: 'runtime/release-transitions',
        publicSummary: 'commit-subject',
      },
    } satisfies Parameters<typeof readReleasePublicSummary>[0]['config'];
    expect(await readReleasePublicSummary({ config, sha: result.sha })).toEqual({
      status: 'unavailable',
      reason: 'synthetic-source',
    });
    expect(
      await readReleasePublicSummary({ config, sha: fixture.sha, sourceKnown: false }),
    ).toEqual({ status: 'unavailable', reason: 'source-unavailable' });
  }
}, 120_000);

for (const lostObservation of [false, true])
  test(`the actual dirty CLI failure retains source identity (lost observation: ${lostObservation})`, async () => {
    const fixture = await createLoopbackDeployFixture({ failGate: true });
    if (lostObservation)
      await writeFile(
        fixture.executables.ssh,
        openSshStandIn(`if [[ "$2" == *release-launcher.sh* ]]; then
  echo 'fixture launch observation unavailable' >&2
  exit 42
fi
exec bash -c "$2"`),
      );
    await writeFile(path.join(fixture.projectRoot, 'dirty.txt'), 'CLI failing snapshot');
    const invocationId = randomUUID();
    const resultFile = path.join(fixture.root, 'cli-result.json');
    const childFile = path.join(fixture.root, 'cli.ts');
    await writeFile(
      childFile,
      `
import { project } from ${JSON.stringify(path.join(fixture.projectRoot, 'scripts/project.ts'))};
import { runDeployCli } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/runner/deploy.ts'))};
import { bindReleaseProject, reachableReleaseProject } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/contract/project.ts'))};
const config = {
  project: reachableReleaseProject(bindReleaseProject(project, ${JSON.stringify(fixture.node.facts)}), ${JSON.stringify(fixture.node.sshHost)}),
  projectRoot: ${JSON.stringify(fixture.projectRoot)},
  artifactRoot: ${JSON.stringify(fixture.artifactRoot)},
  runnerEntrypoint: ${JSON.stringify(fixture.config.runnerEntrypoint)},
  componentGraph: ${JSON.stringify(fixture.config.componentGraph)},
  releaseTransition: { stateDirectory: 'runtime/release-transitions', publicSummary: 'commit-subject' },
};
await runDeployCli(config, ['--direct', '--dirty', '--force-full', '--json',
  '--invocation-id', ${JSON.stringify(invocationId)}, '--result-file', ${JSON.stringify(resultFile)}]);
`,
    );
    const child = await runProcess([process.execPath, childFile], fixture.projectRoot, {
      timeoutMs: 120_000,
      environmentWith: {
        PATH: `${path.dirname(fixture.executables.ssh)}:${Bun.env.PATH}`,
      },
    });
    expect(child.exitCode, child.stderr).toBe(1);
    expect(await Bun.file(resultFile).exists(), child.stderr || child.stdout).toBe(true);
    const result = ReleaseCommandResultSchema.parse(await Bun.file(resultFile).json());
    expect(result.invocationId).toBe(invocationId);
    if (lostObservation) expect(result.attemptId).toBeNull();
    else expect(result.attemptId).not.toBeNull();
    expect(result.sha).not.toBe(fixture.sha);
    expect(result.transition?.summary).toEqual({
      status: 'unavailable',
      reason: 'synthetic-source',
    });
    expect(result.observers?.transition.status).toBe('delivered');
  }, 120_000);
