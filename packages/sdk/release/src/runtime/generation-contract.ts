import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { joinPosixPaths } from '../contract/paths.ts';
import { ReleaseProcessSchema } from '../contract/release-process.ts';

/**
 * Retired `0.309.x` process fields retained ONLY inside `ContentSchema` so historical sealed
 * `runtime-generation/v1` records remain readable and cryptographically verifiable against
 * their original SHA-256 `digest`. New declarations still pass strict `ReleaseProcessSchema`.
 */
const SealedHistoricalStopExitPolicySchema = z.strictObject({
  kind: z.literal('signal-exit-code'),
  codes: z
    .array(z.union([z.literal(130), z.literal(143)]))
    .min(1)
    .max(2)
    .refine(
      (codes) => new Set(codes).size === codes.length,
      'signal exit codes must be unique',
    ),
});

const SealedHistoricalRestartPolicySchema = z.strictObject({
  maxMemoryBytes: z.number().int().positive().optional(),
  minUptimeMs: z.number().int().nonnegative().optional(),
  maxRestarts: z.number().int().nonnegative().optional(),
  backoffMs: z.number().int().positive().optional(),
});

const SealedReleaseProcessSchema = z.strictObject({
  ...ReleaseProcessSchema.shape,
  stopExitPolicy: SealedHistoricalStopExitPolicySchema.optional(),
  interpreterArgs: z.array(z.string()).max(256).optional(),
  restart: SealedHistoricalRestartPolicySchema.optional(),
});

export const ContentSchema = z.strictObject({
  schema: z.literal('runtime-generation/v1'),
  sha: GitShaSchema,
  declarationDigest: Sha256HexSchema,
  releaseRoot: AbsolutePathSchema,
  stateRoot: AbsolutePathSchema,
  process: SealedReleaseProcessSchema,
  databaseNames: z.array(z.string()).max(32),
  managedIdentity: z.boolean(),
  boot: z.strictObject({
    executable: AbsolutePathSchema,
    interpreter: AbsolutePathSchema.optional(),
    /** SHA-256 of the node-installed launcher binary bound to this generation. */
    launcherSha256: Sha256HexSchema.optional(),
    /** Exact command spelling from authenticated historical supervisor source. */
    interpreterCommand: z.string().min(1).optional(),
    interpreterArgs: z.array(z.string()).max(256).optional(),
    /** Retained optional launch mode field for reading historical sealed generations. */
    launch: z.literal('command').optional(),
    args: z.array(z.string()).max(256),
    cwd: AbsolutePathSchema,
  }),
});

export const RuntimeGenerationSchema = ContentSchema.extend({
  digest: Sha256HexSchema,
})
  .strict()
  .superRefine((value, context) => {
    const { digest, ...content } = value;
    if (canonicalDigestPure(content) !== digest)
      context.addIssue({
        code: 'custom',
        path: ['digest'],
        message: 'Runtime generation digest differs',
      });
    if (value.boot.cwd !== joinPosixPaths(value.releaseRoot, value.process.cwd)) {
      context.addIssue({
        code: 'custom',
        path: ['boot', 'cwd'],
        message: 'Generation cwd differs from its declaration',
      });
    }
    if (value.boot.launcherSha256 !== undefined && value.boot.interpreter === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['boot', 'launcherSha256'],
        message: 'Generation launcher digest requires an interpreter path',
      });
    }
  });
export type RuntimeGeneration = z.infer<typeof RuntimeGenerationSchema>;
