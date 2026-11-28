import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readReleaseOrigin } from 'stitchdevkit';
import { readTaskResultPublicationPage } from 'stitchdevkit/release/artifacts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import {
  AcceptedPackageResultsSchema,
  TASK_RESULTS_NOTES_REF,
} from '../scripts/release-transaction/task-result-intent.ts';
import { requireProcess } from './fixtures/run-process.ts';
import {
  stageTaskResultProducer,
  taskResultProducerFixture,
} from './fixtures/task-result-producer.ts';

for (const mutation of [
  'removed',
  'empty',
  'implementation',
  'package',
  'added-package',
]) {
  test(`an origin-staged resume refuses ${mutation} accepted composition before publication and recovers with its original note`, async () => {
    const value = await taskResultProducerFixture();
    const note = await requireProcess(
      [
        'git',
        'notes',
        `--ref=${TASK_RESULTS_NOTES_REF}`,
        'show',
        value.profile.candidateSha,
      ],
      value.repository,
    );
    const { statePath } = await stageTaskResultProducer(value, note);
    expect(JSON.parse(await readFile(statePath, 'utf8')).state).toBe('origin-staged');
    const changed = AcceptedPackageResultsSchema.parse(JSON.parse(note));
    const accepted = changed[0];
    const packed = accepted?.packages[0];
    if (!accepted || !packed) throw new Error('one accepted package was frozen');
    if (mutation === 'removed') {
      await requireProcess(
        [
          'git',
          'notes',
          `--ref=${TASK_RESULTS_NOTES_REF}`,
          'remove',
          value.profile.candidateSha,
        ],
        value.repository,
      );
    } else {
      if (mutation === 'empty') changed.splice(0);
      if (mutation === 'implementation') accepted.result.implementationId = randomUUID();
      if (mutation === 'package')
        Object.assign(packed, { name: '@stitchdevkit/quality' });
      if (mutation === 'added-package') accepted.packages.push({ ...packed });
      await requireProcess(
        [
          'git',
          'notes',
          `--ref=${TASK_RESULTS_NOTES_REF}`,
          'add',
          '--force',
          '--message',
          JSON.stringify(changed),
          value.profile.candidateSha,
        ],
        value.repository,
      );
    }
    const refused = await runCanonicalRelease(value.profile, value.environment);
    expect(refused.status).toBe('failed');
    if (refused.status !== 'failed') throw new Error('the frozen obligation must remain');
    expect(refused.message).toContain(
      mutation === 'package' || mutation === 'added-package'
        ? 'task-result-accepted-composition-invalid'
        : 'task-result-accepted-composition-moved',
    );
    expect(
      (
        await readReleaseOrigin({
          originRoot: value.profile.originRoot,
          publicKeyPem: value.publicKeyPem,
          version: value.profile.version,
        })
      ).status,
    ).toBe('not-found');
    expect(JSON.parse(await readFile(statePath, 'utf8')).state).toBe('origin-staged');
    expect(
      await Bun.file(
        path.join(value.profile.originRoot, 'channels', 'stable.json'),
      ).exists(),
    ).toBeFalse();
    expect(
      await Bun.file(path.join(value.transactionRoot, 'receipt.json')).exists(),
    ).toBeFalse();
    await requireProcess(
      [
        'git',
        'notes',
        `--ref=${TASK_RESULTS_NOTES_REF}`,
        'add',
        '--force',
        '--message',
        note,
        value.profile.candidateSha,
      ],
      value.repository,
    );
    expect((await runCanonicalRelease(value.profile, value.environment)).status).toBe(
      'release-verified',
    );
    const page = await readTaskResultPublicationPage({
      root: value.environment.publicationRoot,
      limit: 500,
    });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error(page.reason);
    expect(page.publications.flatMap((entry) => entry.taskResults ?? [])).toHaveLength(1);
  });
}
