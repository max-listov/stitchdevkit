import { z } from 'zod';
import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';

/** Durable file producers share ownership independently of parser and supervisor. */
export const OwnedLogSourceSchema = z
  .strictObject({
    sourceId: z.string().min(1),
    kind: z.enum([
      'access',
      'error',
      'security',
      'runtime-out',
      'runtime-error',
      'runtime-combined',
    ]),
    scope: z.enum(['project', 'shared-security']),
    owner: z.literal('node-owned'),
    writerId: z.string().min(1),
    file: z
      .string()
      .refine(
        (value) =>
          isAbsolutePath(value) &&
          normalizePosixPath(value) === value &&
          !/[\r\n\0]/.test(value),
        'owned log path must be canonical absolute',
      ),
    format: z.string().min(1),
    semanticRevision: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
    resetCapability: z.enum(['preserve-inode', 'forbidden']),
    retentionSeconds: z.number().int().positive(),
    maxGenerations: z.number().int().positive(),
    maxBytes: z.number().int().positive(),
    mode: z.literal(0o640),
    uid: z.number().int().nonnegative(),
    gid: z.number().int().nonnegative(),
  })
  .superRefine((value, context) => {
    if (
      (value.scope === 'shared-security') !== (value.kind === 'security') ||
      (value.scope === 'shared-security' && value.resetCapability !== 'forbidden')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'shared security is never a project reset capability',
      });
    }
  });
export type OwnedLogSource = z.infer<typeof OwnedLogSourceSchema>;
