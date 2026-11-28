import {
  type TaskResultBuildProof,
  TaskResultBuildProofSchema,
  type TaskResultPublicationProof,
  TaskResultPublicationProofSchema,
} from './task-result-contract.ts';

type Digest = (contents: unknown) => string;
type AsyncDigest = (contents: unknown) => Promise<string>;
interface Binding {
  actual: string;
  contents: unknown;
  reason: string;
}
interface CheckedProof<T> {
  proof: T;
  bindings: Binding[];
}

/** Public artifact identity excludes private task mappings and observer timestamps. */
export function taskResultArtifactContents(
  input: Pick<
    TaskResultBuildProof,
    'project' | 'registry' | 'package' | 'version' | 'sourceSha' | 'archiveDigest'
  >,
) {
  return {
    project: input.project,
    registry: input.registry,
    package: input.package,
    version: input.version,
    sourceSha: input.sourceSha,
    archiveDigest: input.archiveDigest,
  };
}
function buildChecks(input: unknown): CheckedProof<TaskResultBuildProof> {
  const proof = TaskResultBuildProofSchema.parse(input);
  if (
    Date.parse(proof.acceptedAt) > Date.parse(proof.verification.completedAt) ||
    Date.parse(proof.verification.completedAt) > Date.parse(proof.frozenAt)
  )
    throw new Error('task-result-build-proof-invalid');
  const { digest, ...body } = proof;
  return {
    proof,
    bindings: [
      { actual: digest, contents: body, reason: 'task-result-build-proof-invalid' },
      {
        actual: proof.verification.artifactDigest,
        contents: taskResultArtifactContents(proof),
        reason: 'task-result-build-proof-invalid',
      },
    ],
  };
}
function publicationChecks(input: unknown): CheckedProof<TaskResultPublicationProof> {
  const proof = TaskResultPublicationProofSchema.parse(input);
  const build = buildChecks(proof.build);
  const { digest, ...body } = proof;
  return {
    proof,
    bindings: [
      ...build.bindings,
      {
        actual: digest,
        contents: body,
        reason: 'task-result-publication-proof-digest-invalid',
      },
    ],
  };
}

/** One structural/digest verifier, with native synchronous or browser asynchronous hashing. */
export function verifyTaskResultProof(
  input: unknown,
  mode: 'build',
  digest: Digest,
): TaskResultBuildProof;
export function verifyTaskResultProof(
  input: unknown,
  mode: 'publication',
  digest: Digest,
): TaskResultPublicationProof;
export function verifyTaskResultProof(
  input: unknown,
  mode: 'build',
  digest: AsyncDigest,
): Promise<TaskResultBuildProof>;
export function verifyTaskResultProof(
  input: unknown,
  mode: 'publication',
  digest: AsyncDigest,
): Promise<TaskResultPublicationProof>;
export function verifyTaskResultProof(
  input: unknown,
  mode: 'build' | 'publication',
  digest: Digest | AsyncDigest,
):
  | TaskResultBuildProof
  | TaskResultPublicationProof
  | Promise<TaskResultBuildProof | TaskResultPublicationProof> {
  const checked = mode === 'build' ? buildChecks(input) : publicationChecks(input);
  const expected = checked.bindings.map((binding) => digest(binding.contents));
  const finish = (values: string[]) => {
    for (const [index, binding] of checked.bindings.entries())
      if (values[index] !== binding.actual) throw new Error(binding.reason);
    return checked.proof;
  };
  return expected.every((value) => typeof value === 'string')
    ? finish(expected)
    : Promise.all(expected).then(finish);
}
