import {
  type TaskResultBuildProof,
  TaskResultOriginReceiptSchema,
} from '../../../quality/src/task-result-contract.ts';
import { readReleaseOrigin } from '../../../src/release-origin-read.ts';
import { readSuiteManifest } from '../../../src/suite.ts';
import { taskResultArchiveDigest } from './task-result-package.ts';
import {
  MixedTaskResultBuildsError,
  type TaskResultPublicationVerification,
  taskResultProofsFromDigest,
  validatedTaskResultBuilds,
} from './task-result-publication.ts';

/** Read the real signed authority and hash the package object it actually published. */
export async function verifyPublishedOriginTaskResults(input: {
  builds: TaskResultBuildProof[];
  buildEventId: string;
  publicationEventId: string;
  originRoot: string;
  publicKeyPem: string;
  now?: () => Date;
  signal?: AbortSignal;
}): Promise<TaskResultPublicationVerification> {
  let builds: TaskResultBuildProof[];
  try {
    builds = validatedTaskResultBuilds(input.builds);
  } catch (error) {
    return {
      status: 'refused',
      reason:
        error instanceof MixedTaskResultBuildsError
          ? 'mixed-package-builds'
          : 'build-proof-invalid',
    };
  }
  const first = builds[0];
  if (!first) return { status: 'refused', reason: 'build-proof-invalid' };
  input.signal?.throwIfAborted();
  const origin = await readReleaseOrigin({
    originRoot: input.originRoot,
    publicKeyPem: input.publicKeyPem,
    version: first.version,
  });
  input.signal?.throwIfAborted();
  if (origin.status === 'not-found')
    return { status: 'not-published', reason: 'registry-absent' };
  if (origin.status === 'unreadable' || origin.status === 'partial-publication')
    return { status: 'unavailable', reason: 'registry-bytes-unavailable' };
  if (origin.status === 'corrupt-object' || origin.status === 'corrupt-object-size')
    return { status: 'refused', reason: 'published-bytes-mismatch' };
  if (origin.status !== 'ok')
    return { status: 'refused', reason: 'registry-receipt-invalid' };
  if (
    origin.manifest.sourceSha !== first.sourceSha ||
    first.registry !== 'internal-origin'
  )
    return { status: 'refused', reason: 'registry-receipt-foreign' };
  try {
    const suite = await readSuiteManifest(
      origin.objectPaths[origin.manifest.suiteManifest.name] ?? '',
    );
    const packed = suite.packages.find((entry) => entry.name === first.package);
    if (
      !packed ||
      packed.version !== first.version ||
      suite.sourceSha !== first.sourceSha
    )
      return { status: 'refused', reason: 'registry-receipt-foreign' };
    const archiveDigest = await taskResultArchiveDigest(
      origin.objectPaths[packed.archive] ?? '',
    );
    input.signal?.throwIfAborted();
    if (archiveDigest !== packed.sha256)
      return { status: 'refused', reason: 'published-bytes-mismatch' };
    const observedAt = (input.now?.() ?? new Date()).toISOString();
    const receipt = TaskResultOriginReceiptSchema.parse({
      schema: 'task-result-origin-receipt/v1',
      authority: origin.manifest.producer.id,
      receiptId: origin.manifest.releaseDigest,
      url: `release-origin:sha256:${origin.manifest.releaseDigest}`,
      registry: 'internal-origin',
      package: packed.name,
      version: packed.version,
      sourceSha: origin.manifest.sourceSha,
      archiveDigest,
      publishedAt: origin.manifest.publishedAt,
      observedAt,
      releaseDigest: origin.manifest.releaseDigest,
      suiteDigest: origin.manifest.suiteDigest,
      producerKeyId: origin.manifest.producer.keyId,
    });
    return taskResultProofsFromDigest({
      builds,
      buildEventId: input.buildEventId,
      publicationEventId: input.publicationEventId,
      receipt,
      archiveDigest,
      verifiedAt: (input.now?.() ?? new Date()).toISOString(),
    });
  } catch {
    input.signal?.throwIfAborted();
    return { status: 'unavailable', reason: 'registry-bytes-unavailable' };
  }
}
