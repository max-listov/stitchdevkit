import { z } from 'zod';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/** Exact virtual specifiers belong to a declared, statically wired bundler provider. */
export const VirtualModuleDeclarationSchema = z.strictObject({
  specifier: z.string().regex(/^virtual:[a-zA-Z0-9][a-zA-Z0-9_./-]*$/),
  provider: RepositoryRelativePathSchema,
  bundlerConfig: RepositoryRelativePathSchema,
  declaration: RepositoryRelativePathSchema.refine(
    (value) => value.endsWith('.d.ts'),
    'must name a .d.ts ambient declaration',
  ),
});
export type VirtualModuleDeclaration = z.infer<typeof VirtualModuleDeclarationSchema>;

/** Optional declaration context for the public import-boundary API. */
export const ImportBoundaryOptionsSchema = z.strictObject({
  root: z.string().min(1),
  virtualModules: z.array(VirtualModuleDeclarationSchema).optional(),
});
export type ImportBoundaryOptions = z.infer<typeof ImportBoundaryOptionsSchema>;
