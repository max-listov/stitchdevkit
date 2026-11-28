import { canonicalDigest } from 'stitchdevkit';
import { ReleaseRequirementSchema } from '../../src/release-requirements.ts';
import { TaskResultPublicationProofSchema } from '../../src/task-result-contract.ts';

const result = {
  task: { kind: 'work-item', id: '83e5f468-d61d-4e72-8039-cbaab1c60860' },
  implementationId: '80ae9a20-0a74-4baf-984f-cec97c0aa064',
};
const coordinates = {
  project: 'library',
  registry: 'npm',
  package: '@example/library',
  version: '2.0.0',
  sourceSha: 'a'.repeat(40),
  archiveDigest: 'b'.repeat(64),
};
const build = {
  schema: 'task-result-package-build/v1',
  result,
  ...coordinates,
  acceptedSourceSha: coordinates.sourceSha,
  acceptedAt: '2026-01-01T00:00:00.000Z',
  includedFiles: [{ path: 'feature.ts', digest: 'c'.repeat(64) }],
  verification: {
    artifactDigest: canonicalDigest(coordinates),
    gates: ['test'],
    ranOn: { platform: 'linux', arch: 'x64', runtimeVersion: '1.4.2' },
    completedAt: '2026-01-01T00:00:01.000Z',
  },
  frozenAt: '2026-01-01T00:00:02.000Z',
};
const publication = {
  schema: 'task-result-publication/v1',
  buildEventId: `release-publication-${'d'.repeat(64)}`,
  publicationEventId: `release-publication-${'e'.repeat(64)}`,
  build: { ...build, digest: canonicalDigest(build) },
  registryReceipt: {
    schema: 'task-result-registry-receipt/v1',
    authority: 'npm',
    receiptId: 'receipt-1',
    url: 'https://registry.example/package',
    registry: coordinates.registry,
    package: coordinates.package,
    version: coordinates.version,
    sourceSha: coordinates.sourceSha,
    archiveDigest: coordinates.archiveDigest,
    publishedAt: '2026-01-01T00:00:03.000Z',
    observedAt: '2026-01-01T00:00:04.000Z',
  },
  verifiedAt: '2026-01-01T00:00:05.000Z',
};
export const proof = TaskResultPublicationProofSchema.parse({
  ...publication,
  digest: canonicalDigest(publication),
});
export const requirement = ReleaseRequirementSchema.parse({
  task: 'example/library:2026-10-01-feature.md',
  project: coordinates.project,
  registry: coordinates.registry,
  package: coordinates.package,
  requires: 'task-result',
  result,
});
export function proofPage(input: unknown) {
  return {
    schema: 'task-result-publications/v1',
    status: 'ok',
    publications: [
      {
        project: coordinates.project,
        registry: coordinates.registry,
        package: coordinates.package,
        version: coordinates.version,
        sourceSha: coordinates.sourceSha,
        taskResults: [input],
      },
    ],
    complete: true,
    historyComplete: true,
    nextCursor: null,
  };
}
/** Each mutation keeps the recorded digests: shape checks alone must not accept it. */
export const corruptProofs = [
  {
    ...proof,
    build: {
      ...proof.build,
      includedFiles: [{ path: 'feature.ts', digest: '0'.repeat(64) }],
    },
  },
  {
    ...proof,
    build: {
      ...proof.build,
      verification: { ...proof.build.verification, gates: ['check'] },
    },
  },
  { ...proof, registryReceipt: { ...proof.registryReceipt, receiptId: 'other-receipt' } },
  { ...proof, publicationEventId: `release-publication-${'f'.repeat(64)}` },
];
// Re-signing envelopes cannot repair the mismatched generic artifact binding.
const wrongArtifactBuild = {
  ...proof.build,
  verification: { ...proof.build.verification, artifactDigest: '0'.repeat(64) },
};
const { digest: _buildDigest, ...wrongArtifactBody } = wrongArtifactBuild;
const { digest: _publicationDigest, ...publicationBody } = proof;
const wrongArtifactPublication = {
  ...publicationBody,
  build: { ...wrongArtifactBody, digest: canonicalDigest(wrongArtifactBody) },
};
corruptProofs.push({
  ...wrongArtifactPublication,
  digest: canonicalDigest(wrongArtifactPublication),
});
