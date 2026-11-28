import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, readReleaseOrigin } from 'stitchdevkit';
import { readTaskResultPublicationPage } from 'stitchdevkit/release/artifacts';
import {
  compactObservationJournal,
  ObservationJournalRecordSchema,
} from '../packages/sdk/release/src/node/observation/observation-journal.ts';
import { roots } from '../packages/sdk/release/src/node/observation/observation-journal-layout.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../packages/sdk/release/src/publication/observation.ts';
import { ReleasePublicationEventPayloadSchema } from '../packages/sdk/release/src/publication/observation-contract.ts';
import { verifyTaskResultBuildProof } from '../packages/sdk/release/src/task-result/task-result-build.ts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import {
  AcceptedPackageResultsSchema,
  TASK_RESULTS_NOTES_REF,
} from '../scripts/release-transaction/task-result-intent.ts';
import type { TransactionFixture } from './fixtures/release-transaction-host.ts';
import { requireProcess } from './fixtures/run-process.ts';
import {
  stageTaskResultProducer,
  taskResultProducerFixture,
} from './fixtures/task-result-producer.ts';

function note(value: TransactionFixture) {
  return requireProcess(
    [
      'git',
      'notes',
      `--ref=${TASK_RESULTS_NOTES_REF}`,
      'show',
      value.profile.candidateSha,
    ],
    value.repository,
  );
}
function replaceNote(value: TransactionFixture, bytes: string) {
  return requireProcess(
    [
      'git',
      'notes',
      `--ref=${TASK_RESULTS_NOTES_REF}`,
      'add',
      '--force',
      '--message',
      bytes,
      value.profile.candidateSha,
    ],
    value.repository,
  );
}
async function refuse(value: TransactionFixture, reason: string) {
  const outcome = await runCanonicalRelease(value.profile, value.environment);
  expect(outcome.status).toBe('failed');
  if (outcome.status !== 'failed') throw new Error('the frozen obligation must refuse');
  expect(outcome.message).toContain(reason);
  expect(
    (
      await readReleaseOrigin({
        originRoot: value.profile.originRoot,
        publicKeyPem: value.publicKeyPem,
        version: value.profile.version,
      })
    ).status,
  ).toBe('not-found');
  expect(
    await Bun.file(
      path.join(value.profile.originRoot, 'channels', 'stable.json'),
    ).exists(),
  ).toBeFalse();
  expect(
    await Bun.file(path.join(value.transactionRoot, 'receipt.json')).exists(),
  ).toBeFalse();
}

for (const changedNote of [false, true]) {
  test(`retention cannot erase a frozen obligation with ${changedNote ? 'removed' : 'unchanged'} note`, async () => {
    const value = await taskResultProducerFixture();
    await stageTaskResultProducer(value, await note(value));
    expect(
      (
        await compactObservationJournal({
          runtimeRoot: value.environment.publicationRoot,
          retain: 1,
        })
      ).removed,
    ).toBeGreaterThan(0);
    if (changedNote) await replaceNote(value, '[]');
    await refuse(
      value,
      changedNote
        ? 'task-result-accepted-composition-moved'
        : 'task-result-frozen-composition-missing',
    );
  });
}
test('legacy state with compacted history refuses an absent obligation', async () => {
  const value = await taskResultProducerFixture();
  await stageTaskResultProducer(value, await note(value), false);
  await compactObservationJournal({
    runtimeRoot: value.environment.publicationRoot,
    retain: 1,
  });
  await replaceNote(value, '[]');
  await refuse(value, 'task-result-publication-history-incomplete');
});
test('a sealed empty composition cannot acquire a new obligation after staging', async () => {
  const value = await taskResultProducerFixture();
  const original = await note(value);
  await replaceNote(value, '[]');
  await stageTaskResultProducer(value, '[]');
  await replaceNote(value, original);
  await refuse(value, 'task-result-accepted-composition-moved');
});
test('a changed project declaration refuses before origin publication and recovers on its original identity', async () => {
  const value = await taskResultProducerFixture();
  await stageTaskResultProducer(value, await note(value));
  const file = path.join(value.repository, '.passport.json');
  const original = await readFile(file, 'utf8');
  const declaration = JSON.parse(original);
  declaration.identity.project = 'changed-project';
  await writeFile(file, JSON.stringify(declaration));
  await refuse(value, 'task-result-frozen-publication-identity-moved');
  await writeFile(file, original);
  expect((await runCanonicalRelease(value.profile, value.environment)).status).toBe(
    'release-verified',
  );
});
for (const corrupt of ['digest', 'empty-builds', 'event-id', 'event-type']) {
  test(`a ${corrupt} journal corruption cannot disappear through the publication fold`, async () => {
    const value = await taskResultProducerFixture();
    await stageTaskResultProducer(value, await note(value));
    const entries = roots(value.environment.publicationRoot).entries;
    let changed = false;
    for (const name of await readdir(entries)) {
      const file = path.join(entries, name);
      const record = ObservationJournalRecordSchema.parse(
        JSON.parse(await readFile(file, 'utf8')),
      );
      if (record.eventType !== 'release.publication/v1') continue;
      const payload = ReleasePublicationEventPayloadSchema.parse(record.payload);
      if (!payload.evidence.taskResultBuilds?.length) continue;
      const builds = payload.evidence.taskResultBuilds.map(verifyTaskResultBuildProof);
      const build = builds[0];
      if (!build) throw new Error('one package was frozen');
      const damaged =
        corrupt === 'digest'
          ? [{ ...build, ownerCompositionDigest: canonicalDigest([]) }]
          : [];
      await writeFile(
        file,
        JSON.stringify({
          ...record,
          ...(corrupt === 'event-type' ? { eventType: 'release.publication/v2' } : {}),
          ...(corrupt === 'event-id'
            ? { eventId: `release-publication-${'0'.repeat(64)}` }
            : {}),
          payload: {
            ...payload,
            evidence: {
              ...payload.evidence,
              taskResultBuilds:
                corrupt === 'event-id' || corrupt === 'event-type' ? builds : damaged,
            },
          },
        }),
      );
      changed = true;
      break;
    }
    expect(changed).toBeTrue();
    await refuse(
      value,
      corrupt === 'digest'
        ? 'task-result-build-proof-invalid'
        : corrupt === 'event-id'
          ? 'Observation event id points to a different record'
          : corrupt === 'event-type'
            ? 'Publication journal event schema is unsupported'
            : 'Publication journal event is invalid',
    );
  });
}
test('a fresh empty composition works after older journal retention', async () => {
  const value = await taskResultProducerFixture();
  await replaceNote(value, '[]');
  const run: PublicationRunDeclaration = {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-suite',
      registry: 'internal-origin',
      packageName: 'suite',
    },
    invocationId: randomUUID(),
    sha: value.profile.candidateSha,
    version: '1.2.2',
    tag: 'v1.2.2',
    plannedStages: ['old-stage'],
  };
  for (let i = 0; i < 2; i++)
    await appendPublicationEvent({
      root: value.environment.publicationRoot,
      run,
      transition: {
        stage: 'old-stage',
        state: 'running',
        transitionOrdinal: 1,
        transitionKey: `old-${i}`,
        occurredAt: new Date().toISOString(),
      },
    });
  await compactObservationJournal({
    runtimeRoot: value.environment.publicationRoot,
    retain: 1,
  });
  expect((await runCanonicalRelease(value.profile, value.environment)).status).toBe(
    'release-verified',
  );
});
test('one native artifact proves two accepted results with a stable replay', async () => {
  const value = await taskResultProducerFixture();
  const accepted = AcceptedPackageResultsSchema.parse(JSON.parse(await note(value)));
  const first = accepted[0]?.packages[0];
  if (!first || !accepted[0]) throw new Error('one acceptance is present');
  accepted.push({
    ...accepted[0],
    result: {
      ...accepted[0].result,
      task: { kind: 'work-item', id: randomUUID() },
    },
    packages: [{ ...first }],
  });
  await replaceNote(value, JSON.stringify(accepted));
  expect((await runCanonicalRelease(value.profile, value.environment)).status).toBe(
    'release-verified',
  );
  const page = await readTaskResultPublicationPage({
    root: value.environment.publicationRoot,
    limit: 500,
  });
  expect(page.status).toBe('ok');
  if (page.status !== 'ok') throw new Error(page.reason);
  expect(page.publications.flatMap((entry) => entry.taskResults ?? [])).toHaveLength(2);
  expect(await runCanonicalRelease(value.profile, value.environment)).toMatchObject({
    status: 'release-verified',
  });
  expect(
    await readTaskResultPublicationPage({
      root: value.environment.publicationRoot,
      limit: 500,
    }),
  ).toEqual(page);
});

test('native task-result staging reports a refused gate before creating any tag', async () => {
  const value = await taskResultProducerFixture();
  value.behaviour.gates = async () => {
    throw new Error('native-prerequisite-refusal-control');
  };
  await expect(stageTaskResultProducer(value, await note(value))).rejects.toThrow(
    'native-prerequisite-refusal-control',
  );
  expect(value.commands.some((command) => command.includes('git mktag'))).toBe(false);
  const state = JSON.parse(
    await readFile(path.join(value.transactionRoot, 'state.json'), 'utf8'),
  );
  expect(state.state).toBe('gates-running');
  expect(state.tagObject).toBeNull();
});
