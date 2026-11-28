import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readReleaseOrigin } from 'stitchdevkit';
import { readTaskResultPublicationPage } from 'stitchdevkit/release/artifacts';
import { resolveReleaseRequirements } from '../packages/sdk/quality/src/task-result-resolver.ts';
import { readObservationJournal } from '../packages/sdk/release/src/node/observation/observation-journal.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../packages/sdk/release/src/publication/observation.ts';
import { findPublicationRuns } from '../packages/sdk/release/src/publication/runs-read.ts';
import { readDeclaredReleaseContent } from '../packages/sdk/release/src/release/content.ts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import { RESULT, taskResultProducerFixture } from './fixtures/task-result-producer.ts';

function legacyRun(sha: string): PublicationRunDeclaration {
  return {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-library',
      registry: 'npm',
      packageName: 'example-library',
    },
    invocationId: randomUUID(),
    sha,
    version: '0.66.1',
    plannedStages: ['gate', 'publish', 'attest'],
  };
}

test('verified intermediate checkpoints do not publish or hide later task results across page boundaries', async () => {
  const value = await taskResultProducerFixture();
  const run = legacyRun(value.profile.candidateSha);
  for (const [index, stage] of run.plannedStages.entries()) {
    await appendPublicationEvent({
      root: value.environment.publicationRoot,
      run,
      transition: {
        state: 'verified',
        stage,
        transitionOrdinal: index + 1,
        occurredAt: new Date().toISOString(),
      },
    });
  }
  const first = await readTaskResultPublicationPage({
    root: value.environment.publicationRoot,
    limit: 1,
  });
  expect(first.status).toBe('ok');
  if (first.status !== 'ok') throw new Error(first.reason);
  expect(first.publications).toEqual([]);
  expect(first.complete).toBeFalse();
  expect(first.nextCursor).not.toBeNull();
  expect(await runCanonicalRelease(value.profile, value.environment)).toMatchObject({
    status: 'release-verified',
  });
  const page = await readTaskResultPublicationPage({
    root: value.environment.publicationRoot,
    limit: 500,
  });
  expect(page.status).toBe('ok');
  if (page.status !== 'ok') throw new Error(page.reason);
  expect(page.publications.filter((item) => item.package === 'example-library')).toEqual([
    {
      project: 'example-library',
      registry: 'npm',
      package: 'example-library',
      version: '0.66.1',
      sourceSha: value.profile.candidateSha,
    },
  ]);
  const proofs = page.publications.flatMap((item) => item.taskResults ?? []);
  expect(proofs).toHaveLength(1);
  const proof = proofs[0];
  if (!proof) throw new Error('a native publication proves the accepted result');
  const resolved = await resolveReleaseRequirements({
    requirements: [
      {
        task: 'example/library:2026-10-07-task-result.md',
        project: proof.build.project,
        registry: proof.build.registry,
        package: proof.build.package,
        requires: 'task-result',
        result: RESULT,
      },
    ],
    readPage: ({ cursor }) =>
      readTaskResultPublicationPage({
        root: value.environment.publicationRoot,
        cursor,
        limit: 1,
      }),
  });
  expect(resolved.results.map((item) => item.status)).toEqual(['satisfied']);
  expect(resolved.historyComplete).toBeTrue();
  expect(resolved.pagesRead).toBeGreaterThan(3);
});

for (const invalid of ['mapping', 'ordinal']) {
  test(`a nonterminal ${invalid} refuses before claiming a publication`, async () => {
    const value = await taskResultProducerFixture();
    const run = legacyRun(value.profile.candidateSha);
    await appendPublicationEvent({
      root: value.environment.publicationRoot,
      run: invalid === 'mapping' ? { ...run, evidence: { taskResults: [{}] } } : run,
      transition: {
        state: 'verified',
        stage: 'gate',
        transitionOrdinal: invalid === 'ordinal' ? 2 : 1,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(
      await readTaskResultPublicationPage({
        root: value.environment.publicationRoot,
        limit: 500,
      }),
    ).toMatchObject({ status: 'unavailable', reason: 'incomplete-link' });
  });
}

test('a forged checkpoint cursor cannot skip a later invalid record after a valid proof', async () => {
  const value = await taskResultProducerFixture();
  expect((await runCanonicalRelease(value.profile, value.environment)).status).toBe(
    'release-verified',
  );
  const run = legacyRun(value.profile.candidateSha);
  const checkpoint = await appendPublicationEvent({
    root: value.environment.publicationRoot,
    run,
    transition: {
      state: 'verified',
      stage: 'gate',
      transitionOrdinal: 1,
      occurredAt: new Date().toISOString(),
    },
  });
  const invalid = await appendPublicationEvent({
    root: value.environment.publicationRoot,
    run,
    transition: {
      state: 'verified',
      stage: 'publish',
      transitionOrdinal: 3,
      occurredAt: new Date().toISOString(),
    },
  });
  const resolve = () =>
    resolveReleaseRequirements({
      requirements: [
        {
          task: 'example/library:2026-10-07-task-result.md',
          project: 'stitchdevkit',
          registry: 'signed-origin',
          package: 'stitchdevkit',
          requires: 'task-result',
          result: RESULT,
        },
      ],
      readPage: ({ cursor }) =>
        readTaskResultPublicationPage({
          root: value.environment.publicationRoot,
          cursor,
          limit: 1,
        }),
    });
  expect((await resolve()).results).toMatchObject([
    { status: 'unavailable', reason: 'incomplete-link' },
  ]);
  const file = path.join(
    value.environment.publicationRoot,
    'state/runtime/observation/entries',
    `${checkpoint.cursor}.json`,
  );
  await writeFile(file, JSON.stringify({ ...checkpoint, cursor: invalid.cursor }));
  expect(
    await readObservationJournal({ runtimeRoot: value.environment.publicationRoot }),
  ).toMatchObject({ status: 'corrupt-record', cursor: checkpoint.cursor });
  expect(
    await readTaskResultPublicationPage({ root: value.environment.publicationRoot }),
  ).toMatchObject({ status: 'unavailable', reason: 'history-corrupt' });
  expect((await resolve()).results).toMatchObject([
    { status: 'unavailable', reason: 'history-corrupt' },
  ]);
  await writeFile(file, JSON.stringify(checkpoint));
  expect((await resolve()).results).toMatchObject([
    { status: 'unavailable', reason: 'incomplete-link' },
  ]);
});

test('canonical producer freezes accepted results before publish and resumes the same package journal without duplicates', async () => {
  const value = await taskResultProducerFixture(false, true);
  const content = await readDeclaredReleaseContent({
    repositoryRoot: value.repository,
    sha: value.profile.candidateSha,
  });
  const gated = await runCanonicalRelease(value.profile, value.environment, {
    stopAfterGates: true,
  });
  if (gated.status === 'failed') throw new Error(gated.message);
  expect(gated.status).toBe('gates-passed');
  const released = await runCanonicalRelease(value.profile, value.environment);
  expect(released.status).toBe('release-verified');
  const first = await readTaskResultPublicationPage({
    root: value.environment.publicationRoot,
    limit: 500,
  });
  expect(first.status).toBe('ok');
  if (first.status !== 'ok') throw new Error(first.reason);
  const result = first.publications.flatMap((entry) => entry.taskResults ?? []);
  expect(result).toHaveLength(1);
  expect(result[0]?.build.result).toEqual(RESULT);
  expect(Date.parse(result[0]?.build.frozenAt ?? '')).toBeLessThanOrEqual(
    Date.parse(result[0]?.registryReceipt.publishedAt ?? ''),
  );
  expect(await runCanonicalRelease(value.profile, value.environment)).toMatchObject({
    status: 'release-verified',
  });
  expect(
    await readTaskResultPublicationPage({
      root: value.environment.publicationRoot,
      limit: 500,
    }),
  ).toEqual(first);
  const runs = await findPublicationRuns({
    root: value.environment.publicationRoot,
    version: value.profile.version,
  });
  expect(
    runs.runs.filter((entry) => entry.identity.packageName === 'stitchdevkit'),
  ).toHaveLength(1);
  const history = await readObservationJournal({
    runtimeRoot: value.environment.publicationRoot,
  });
  if (history.status !== 'ok') throw new Error('expected native publication journal');
  const childEvents = history.records.filter(
    (entry) =>
      entry.eventType === 'release.publication/v1' &&
      'packageName' in entry.observation &&
      entry.observation.packageName === 'stitchdevkit',
  );
  expect(childEvents).toHaveLength(3);
  for (const event of childEvents) {
    expect(event.payload.releaseContent).toEqual(content);
    expect(event.payload.releaseIntent).toMatchObject({ workItems: { status: 'none' } });
  }
  expect(
    runs.runs.find((entry) => entry.identity.packageName === 'stitchdevkit'),
  ).toMatchObject({
    releaseContent: content,
    releaseIntent: { workItems: { status: 'none' } },
  });
});
test('excluded accepted bytes refuse before any origin publication', async () => {
  const value = await taskResultProducerFixture(true);
  const released = await runCanonicalRelease(value.profile, value.environment);
  expect(released.status).toBe('failed');
  if (released.status !== 'failed') throw new Error('the accepted bytes must be present');
  expect(released.message).toContain('task-result-package-result-excluded-or-reverted');
  expect(
    (
      await readReleaseOrigin({
        originRoot: value.profile.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: value.profile.version,
      })
    ).status,
  ).toBe('not-found');
});
