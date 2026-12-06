import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseIdentitySchema } from '../release/identity.ts';

/**
 * Release identity says the code is the same; artifact identity says the bytes
 * are.
 *
 * They are deliberately different objects. Platform, architecture and runtime
 * version sit on the binding side of release identity — otherwise two deployments on
 * different architectures are incomparable forever and the operator's question
 * dies for the wrong reason — but they are exactly what decides whether one
 * node's bytes will run on another. So they come back here, and nowhere else.
 */
export const ArtifactIdentitySchema = z.strictObject({
  schema: z.literal('artifact-identity/v1'),
  release: ReleaseIdentitySchema,
  platform: z.string().min(1),
  arch: z.string().min(1),
  runtimeVersion: z.string().min(1),
  digest: Sha256HexSchema,
});

export type ArtifactIdentity = z.infer<typeof ArtifactIdentitySchema>;

/**
 * The target of an artifact that nothing executes: a directory of files a node serves is the same
 * bytes on every machine, so the machine that built it need not be the kind that receives it.
 * Written in all three fields of the target, and admitted only by a release that starts no
 * process: an artifact with a binary in it is still made for one platform, whatever it claims.
 */
export const ARTIFACT_TARGET_ANY = 'any';
