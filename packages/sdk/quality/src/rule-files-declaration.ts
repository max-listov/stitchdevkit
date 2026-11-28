import { z } from 'zod';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/**
 * The rule files of a repository and the roots a path in them is read under.
 *
 * A rule that points at a document or a module is only as good as the pointer: a section cut from a
 * document, a file renamed, and the rule keeps citing it with nothing turning red. Every path the
 * declared rule files quote in backticks under one of `linkRoots` must exist.
 */
export const RuleFilesDeclarationSchema = z.strictObject({
  files: z.array(RepositoryRelativePathSchema).min(1).max(64),
  linkRoots: z.array(RepositoryRelativePathSchema).min(1).max(64),
});
export type RuleFilesDeclaration = z.infer<typeof RuleFilesDeclarationSchema>;
