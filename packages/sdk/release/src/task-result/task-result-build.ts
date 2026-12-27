import { z } from 'zod';
import {
  type TaskResultBuildProof,
  type TaskResultIdentity,
  TaskResultIdentitySchema,
  TaskResultIncludedFileSchema,
} from '../../../quality/src/task-result-contract.ts';
import {
  taskResultArtifactContents,
  verifyTaskResultProof,
} from '../../../quality/src/task-result-proof.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ArtifactGateReceiptSchema } from '../artifact/artifact-gate-receipt.ts';
import {
  type PublicationRunDeclaration,
  publicationEvent,
} from '../publication/observation.ts';
import {
  assertTaskResultPackedIdentity,
  readTaskResultPackageFile,
  taskResultArchiveDigest,
  taskResultBytesDigest,
} from './task-result-package.ts';

function taskResultArtifactIdentity(
  input: Pick<
    TaskResultBuildProof,
    'project' | 'registry' | 'package' | 'version' | 'sourceSha' | 'archiveDigest'
  >,
): string {
  return canonicalDigest(taskResultArtifactContents(input));
}
export function verifyTaskResultBuildProof(input: unknown): TaskResultBuildProof {
  return verifyTaskResultProof(input, 'build', canonicalDigest);
}
interface AcceptedTaskResult {
  result: TaskResultIdentity;
  acceptedSourceSha: string;
  acceptedAt: string;
  includedFiles: Array<z.infer<typeof TaskResultIncludedFileSchema>>;
}
/** Owner-side freeze: mandatory gates execute over these exact packed bytes. */
export async function freezeTaskResultPackageBuild(input: {
  run: PublicationRunDeclaration;
  archivePath: string;
  accepted: AcceptedTaskResult[];
  ownerCompositionDigest?: string;
  gates: Array<{
    id: string;
    run: (context: { archivePath: string; artifactDigest: string }) => Promise<void>;
  }>;
  now?: () => Date;
}): Promise<TaskResultBuildProof[]> {
  const now = input.now ?? (() => new Date());
  const event = publicationEvent({
    run: input.run,
    transition: {
      stage: input.run.plannedStages[0] ?? '',
      state: 'running',
      transitionOrdinal: 1,
      occurredAt: now().toISOString(),
    },
  });
  const acceptances = z
    .array(
      z.strictObject({
        result: TaskResultIdentitySchema,
        acceptedSourceSha: GitShaSchema,
        acceptedAt: UtcInstantSchema,
        includedFiles: z.array(TaskResultIncludedFileSchema).min(1).max(256),
      }),
    )
    .min(1)
    .max(64)
    .parse(input.accepted);
  if (
    new Set(acceptances.map((accepted) => canonicalDigest(accepted.result))).size !==
    acceptances.length
  )
    throw new Error('task-result-build-duplicate-result');
  const gates = z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/))
    .min(1)
    .max(64)
    .parse(input.gates.map((gate) => gate.id));
  if (new Set(gates).size !== gates.length)
    throw new Error('task-result-build-duplicate-gate');
  const archiveDigest = await taskResultArchiveDigest(input.archivePath);
  const packageIdentity = {
    project: event.observation.projectId,
    registry: event.observation.registry,
    package: event.observation.packageName,
    version: event.payload.version,
    sourceSha: event.sha,
    archiveDigest,
  };
  await assertTaskResultPackedIdentity(input.archivePath, packageIdentity);
  for (const accepted of acceptances) {
    if (
      new Set(accepted.includedFiles.map((file) => file.path)).size !==
      accepted.includedFiles.length
    )
      throw new Error('task-result-build-duplicate-member');
    for (const file of accepted.includedFiles) {
      if (
        taskResultBytesDigest(
          await readTaskResultPackageFile(input.archivePath, file.path),
        ) !== file.digest
      )
        throw new Error('task-result-package-result-excluded-or-reverted');
    }
  }
  const artifactDigest = taskResultArtifactIdentity(packageIdentity);
  for (const gate of input.gates)
    await gate.run({ archivePath: input.archivePath, artifactDigest });
  if ((await taskResultArchiveDigest(input.archivePath)) !== archiveDigest)
    throw new Error('task-result-package-changed-during-verification');
  const completedAt = now().toISOString();
  const verification = ArtifactGateReceiptSchema.parse({
    schema: 'artifact-gate-receipt/v1',
    artifactDigest,
    /* The identity of a packed task result already commits to the archive's digest. */
    contentDigest: archiveDigest,
    gates: [...gates].sort(),
    ranOn: {
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: Bun.version,
    },
    completedAt,
  });
  return acceptances.map((accepted) => {
    const body = {
      schema: 'task-result-package-build/v1',
      ...packageIdentity,
      ...accepted,
      ...(input.ownerCompositionDigest === undefined
        ? {}
        : {
            ownerCompositionDigest: Sha256HexSchema.parse(input.ownerCompositionDigest),
          }),
      verification: {
        artifactDigest: verification.artifactDigest,
        gates: verification.gates,
        ranOn: verification.ranOn,
        completedAt: verification.completedAt,
      },
      frozenAt: now().toISOString(),
    };
    return verifyTaskResultBuildProof({ ...body, digest: canonicalDigest(body) });
  });
}
