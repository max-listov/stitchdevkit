import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { joinPosixPaths } from '../contract/paths.ts';
import { ReleaseProcessSchema } from '../contract/release-process.ts';

export const ContentSchema = z.strictObject({
  schema: z.literal('runtime-generation/v1'),
  sha: GitShaSchema,
  declarationDigest: Sha256HexSchema,
  releaseRoot: AbsolutePathSchema,
  stateRoot: AbsolutePathSchema,
  process: ReleaseProcessSchema,
  databaseNames: z.array(z.string()).max(32),
  managedIdentity: z.boolean(),
  boot: z.strictObject({
    executable: AbsolutePathSchema,
    interpreter: AbsolutePathSchema.optional(),
    /** Exact command spelling from authenticated historical supervisor source. */
    interpreterCommand: z.string().min(1).optional(),
    interpreterArgs: z.array(z.string()).max(256).optional(),
    /**
     * `command`: PM2 starts the interpreter as the program, the entry as its argument.
     * Absent: PM2 was given the interpreter by name, as earlier generations ran.
     */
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
  });
export type RuntimeGeneration = z.infer<typeof RuntimeGenerationSchema>;
