import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalDigest,
  generateReleaseOriginIdentity,
  readReleaseOrigin,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
  stageReleaseOrigin,
} from 'stitchdevkit';
import {
  ReleaseRequirementSchema,
  resolveReleaseRequirements,
} from 'stitchdevkit/quality/requirements';
import { writeNativeTaskResultSuite } from '../../../../test/fixtures/native-task-result-suite.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { publishReleaseOriginVersion } from '../../src/release-origin-publish.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import { freezeTaskResultPackageBuild } from '../src/task-result/task-result-build.ts';
import {
  appendTaskResultBuildEvidence,
  appendTaskResultPublicationEvidence,
  readTaskResultPublicationPage,
} from '../src/task-result/task-result-journal.ts';
import { verifyPublishedOriginTaskResults } from '../src/task-result/task-result-origin.ts';
import { readTaskResultPackageFile } from '../src/task-result/task-result-package.ts';
import { RESULT } from './fixtures/task-result/owner.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('signed-task-result-');
  const sha = 'a'.repeat(40);
  const packed = await writeNativeTaskResultSuite(
    path.join(root, 'packages'),
    path.join(root, 'suite'),
    '0.2.0',
    sha,
  );
  const archivePath = path.join(root, 'suite', 'stitchdevkit-0.2.0.tgz');
  const sourceArchivePath = path.join(root, 'source.tar.gz');
  await writeFile(sourceArchivePath, 'source');
  const keys = {
    privateKeyPath: path.join(root, 'private.pem'),
    publicKeyPath: path.join(root, 'public.pem'),
  };
  await generateReleaseOriginIdentity(keys);
  const publicKeyPem = await readReleaseOriginPublicKey(keys.publicKeyPath);
  const originRoot = path.join(root, 'origin');
  await mkdir(originRoot);
  const run: PublicationRunDeclaration = {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'library',
      registry: 'internal-origin',
      packageName: 'stitchdevkit',
    },
    invocationId: randomUUID(),
    version: '0.2.0',
    sha,
    plannedStages: ['build', 'publish'],
  };
  const accepted = [
    {
      result: RESULT,
      acceptedSourceSha: sha,
      acceptedAt: new Date(Date.now() - 1000).toISOString(),
      includedFiles: [
        {
          path: 'index.js',
          digest: createHash('sha256')
            .update(await readTaskResultPackageFile(archivePath, 'index.js'))
            .digest('hex'),
        },
      ],
    },
  ];
  const gates = [
    {
      id: 'packed-api',
      run: async ({ archivePath }: { archivePath: string }) => {
        const program = (
          await readTaskResultPackageFile(archivePath, 'index.js')
        ).toString('utf8');
        expect(
          await requireProcess(
            [
              'bun',
              '--eval',
              `${program}\nconsole.log(JSON.stringify([accepts("12345"), accepts("123456")]));`,
            ],
            root,
          ),
        ).toBe('[true,false]');
      },
    },
  ];
  const builds = await freezeTaskResultPackageBuild({
    run,
    archivePath,
    accepted,
    gates,
  });
  const frozen = await appendTaskResultBuildEvidence({
    root,
    run,
    builds,
    transition: {
      stage: 'build',
      state: 'running',
      transitionOrdinal: 1,
      occurredAt: new Date().toISOString(),
    },
  });
  const publish = async () => {
    const staged = await stageReleaseOrigin({
      originRoot,
      suiteManifestPath: packed.manifestPath,
      sourceArchivePath,
      privateKeyPem: await readReleaseOriginPrivateKey(keys.privateKeyPath),
      producerId: 'signed-producer',
      publishedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      retentionUntil: new Date(Date.now() + 172800000).toISOString(),
    });
    const stagedPath = path.join(
      originRoot,
      'staging',
      `${staged.manifest.releaseDigest}.json`,
    );
    await publishReleaseOriginVersion({
      originRoot,
      stagedManifestPath: stagedPath,
      publicKeyPem,
    });
    const published = await appendPublicationEvent({
      root,
      run,
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 2,
        occurredAt: new Date().toISOString(),
      },
    });
    return published;
  };
  return {
    root,
    originRoot,
    publicKeyPem,
    run,
    archivePath,
    accepted,
    gates,
    builds,
    frozen,
    publish,
  };
}

test('native package result is frozen before signed-origin publication and resolves through the existing journal', async () => {
  const value = await fixture();
  const input = {
    builds: value.builds,
    buildEventId: value.frozen.eventId,
    publicationEventId: `release-publication-${'0'.repeat(64)}`,
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
  };
  expect(await verifyPublishedOriginTaskResults(input)).toEqual({
    status: 'not-published',
    reason: 'registry-absent',
  });
  const published = await value.publish();
  const verified = await verifyPublishedOriginTaskResults({
    ...input,
    publicationEventId: published.eventId,
  });
  expect(verified.status).toBe('verified');
  if (verified.status !== 'verified') throw new Error(JSON.stringify(verified));
  expect(verified.proofs[0]?.registryReceipt.schema).toBe(
    'task-result-origin-receipt/v1',
  );
  expect(JSON.stringify(verified.proofs)).not.toContain(value.root);
  const first = await appendTaskResultPublicationEvidence({
    root: value.root,
    publicationEventId: published.eventId,
    proofs: verified.proofs,
  });
  expect(
    (
      await appendTaskResultPublicationEvidence({
        root: value.root,
        publicationEventId: published.eventId,
        proofs: verified.proofs,
      })
    ).cursor,
  ).toBe(first.cursor);
  const requirement = ReleaseRequirementSchema.parse({
    task: 'example/library:2026-10-01-result.md',
    project: 'library',
    registry: 'internal-origin',
    package: 'stitchdevkit',
    requires: 'task-result',
    result: RESULT,
    after: '0.1.0',
  });
  const resolved = await resolveReleaseRequirements({
    requirements: [requirement],
    readPage: async ({ cursor }) =>
      readTaskResultPublicationPage({ root: value.root, cursor }),
  });
  expect(resolved.results[0]?.status).toBe('satisfied');
});

test('wrong signer, source, package, accepted implementation and corrupted origin bytes cannot prove inclusion', async () => {
  const value = await fixture();
  const published = await value.publish();
  const input = {
    builds: value.builds,
    buildEventId: value.frozen.eventId,
    publicationEventId: published.eventId,
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
  };
  const other = {
    privateKeyPath: path.join(value.root, 'other-private.pem'),
    publicKeyPath: path.join(value.root, 'other-public.pem'),
  };
  await generateReleaseOriginIdentity(other);
  expect(
    await verifyPublishedOriginTaskResults({
      ...input,
      publicKeyPem: await readReleaseOriginPublicKey(other.publicKeyPath),
    }),
  ).toEqual({ status: 'refused', reason: 'registry-receipt-invalid' });
  const foreign = await freezeTaskResultPackageBuild({
    run: { ...value.run, sha: 'b'.repeat(40) },
    archivePath: value.archivePath,
    accepted: value.accepted,
    gates: value.gates,
  });
  expect(await verifyPublishedOriginTaskResults({ ...input, builds: foreign })).toEqual({
    status: 'refused',
    reason: 'registry-receipt-foreign',
  });
  const accepted = value.accepted[0];
  if (!accepted) throw new Error('a result was accepted before packing');
  await expect(
    freezeTaskResultPackageBuild({
      run: value.run,
      archivePath: value.archivePath,
      accepted: [
        {
          ...accepted,
          includedFiles: [{ path: 'index.js', digest: '0'.repeat(64) }],
        },
      ],
      gates: value.gates,
    }),
  ).rejects.toThrow('task-result-package-result-excluded-or-reverted');
  const first = value.builds[0];
  if (!first) throw new Error('a frozen result exists');
  const body = {
    ...first,
    includedFiles: [{ path: 'index.js', digest: '0'.repeat(64) }],
  };
  expect(
    await verifyPublishedOriginTaskResults({
      ...input,
      builds: [{ ...body, digest: canonicalDigest(body) }],
    }),
  ).toEqual({ status: 'refused', reason: 'build-proof-invalid' });
  const origin = await readReleaseOrigin({
    originRoot: value.originRoot,
    publicKeyPem: value.publicKeyPem,
    version: '0.2.0',
  });
  if (origin.status !== 'ok') throw new Error(origin.status);
  const archive = origin.objectPaths['stitchdevkit-0.2.0.tgz'];
  if (!archive) throw new Error('the signed archive exists');
  const bytes = await readFile(archive);
  await writeFile(archive, Buffer.concat([bytes, Buffer.from('corrupt')]));
  expect(await verifyPublishedOriginTaskResults(input)).toEqual({
    status: 'refused',
    reason: 'published-bytes-mismatch',
  });
  const cancellation = new AbortController();
  cancellation.abort();
  await expect(
    verifyPublishedOriginTaskResults({ ...input, signal: cancellation.signal }),
  ).rejects.toThrow();
});
