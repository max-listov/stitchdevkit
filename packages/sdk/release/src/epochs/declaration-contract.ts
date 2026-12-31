import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { RelativePathSchema } from '../contract/paths.ts';

/** `extraLogs` of a project that does not have node-owned logging: exact files, no globs. */
const ExtraLogKindSchema = z.enum(['app', 'nginx-access', 'nginx-error']);

/**
 * The one variable part an `extraLogs` name may carry: the commit of the release that wrote
 * it, as a project's own release step names the logs of a process it starts per commit
 * (`backend-candidate-{commit}-out.log`). It stands in the file name only and matches 7 to
 * 40 lowercase hex digits; every file it matches is one generation of the declared log.
 */
export const COMMIT_PLACEHOLDER = '{commit}';

export const ExtraLogDeclarationSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    kind: ExtraLogKindSchema,
    path: absolutePath('extra log must be absolute'),
    rotations: z.boolean().optional(),
    /** The name carries `{commit}`: the declared log is the family of its per-commit files. */
    perCommit: z.boolean().optional(),
  })
  .refine(
    (declaration) =>
      declaration.perCommit === true
        ? !path.dirname(declaration.path).includes(COMMIT_PLACEHOLDER) &&
          path.basename(declaration.path).split(COMMIT_PLACEHOLDER).length === 2 &&
          declaration.rotations !== true
        : !declaration.path.includes(COMMIT_PLACEHOLDER),
    `a per-commit extra log names ${COMMIT_PLACEHOLDER} once, in its file name, and has no rotations; any other extra log names none`,
  );
export type ExtraLogDeclaration = z.infer<typeof ExtraLogDeclarationSchema>;

/**
 * What a project declares about its epochs, once, on its release project: the logs the
 * node does not own and the script that prints the project's own numbers.
 */
export const EpochsDeclarationSchema = z.strictObject({
  extraLogs: z.array(ExtraLogDeclarationSchema).optional(),
  /** A script, relative to the project root, printing `{"metrics":[{"name","value","unit"}]}`. */
  probe: RelativePathSchema.optional(),
});
