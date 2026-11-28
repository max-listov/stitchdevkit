import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { readConsumerOriginProfile } from '../../../../src/consumer-update/origin-profile.ts';
import { releaseOriginKeyId } from '../../../../src/release-origin-identity.ts';
import { replicateReleaseOrigin } from '../../../../src/release-origin-replica.ts';
import {
  approvedNodeOwnerSource,
  type NodeOwnerSourceApproval,
} from './owner-source-identity.ts';
import { NodeSurfaceUpdateSchema, updateNodeSurface } from './surface-update.ts';

/**
 * What the owner-source update prints and what its caller reads: one shape for the producer,
 * the command and the replicator. `surface` is null when the update was not asked for.
 */
export const NodeOwnerSourceUpdateAnswerSchema = z.object({
  schema: z.literal('node-owner-source-update/v1'),
  replication: z
    .object({ status: z.enum(['replicated', 'already-current']) })
    .loose()
    .nullable(),
  surface: NodeSurfaceUpdateSchema.nullable(),
});

/** The approved source reader replaces neither the target's public key nor update policy. */
export async function updateNodeFromOwnerSource(input: {
  sourceRoot: string;
  originRoot: string;
  trustKey: string;
  approval: NodeOwnerSourceApproval;
  skipUpdate?: boolean;
  targetRoot?: string;
  homeDirectory?: string;
  runtime?: string;
  surface?: typeof updateNodeSurface;
}) {
  const retainedKey = async () =>
    String(await readBoundedRegularFile(input.trustKey, 16_384));
  const publicKeyPem = await retainedKey();
  const verify = async (originRoot: string) =>
    approvedNodeOwnerSource({
      originRoot,
      publicKeyPem: await retainedKey(),
      approval: input.approval,
    });
  const verifyTargetBinding = async () => {
    const profile = await readConsumerOriginProfile(input);
    if (
      profile.status !== 'installed' ||
      path.resolve(profile.profile.originRoot) !== path.resolve(input.originRoot) ||
      path.resolve(profile.profile.publicKeyPath) !== path.resolve(input.trustKey) ||
      releaseOriginKeyId(profile.publicKeyPem) !== input.approval.keyId
    )
      throw new Error('owner-source-target-binding-mismatch');
  };
  const source = await verify(input.sourceRoot);
  if (!input.skipUpdate) await verifyTargetBinding();
  const replication =
    path.resolve(input.sourceRoot) === path.resolve(input.originRoot)
      ? null
      : await replicateReleaseOrigin({
          sourceRoot: input.sourceRoot,
          targetRoot: input.originRoot,
          publicKeyPem,
          source: 'authenticated owner source installer',
          expectedStatementDigest: input.approval.channelStatementDigest,
        });
  if (
    replication !== null &&
    replication.status !== 'replicated' &&
    replication.status !== 'already-current'
  )
    throw new Error(`owner-source-replication-refused: ${replication.status}`);
  const head = replication === null ? source : await verify(input.originRoot);
  const surface = input.skipUpdate
    ? null
    : await (input.surface ?? updateNodeSurface)({
        head,
        ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
        ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
        ...(input.runtime ? { runtime: input.runtime } : {}),
        revalidateAuthority: async () => {
          await verify(input.sourceRoot);
          await verify(input.originRoot);
          await verifyTargetBinding();
        },
      });
  return NodeOwnerSourceUpdateAnswerSchema.parse({
    schema: 'node-owner-source-update/v1',
    replication,
    surface,
  });
}
