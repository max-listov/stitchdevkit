import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { isKnownDocumentBlock } from './document-blocks/check.ts';
import { PASSPORT_FILE, type Passport } from './passport-schema.ts';

const CUSTOM_BLOCK_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const RETIRED_BASE_PREFIX = 'base-';

/** What a schema is asked for. The project parses with its own copy of Zod, so no class is compared. */
const SchemaShape = z.custom<z.ZodType>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'safeParse') === 'function',
  'is not a Zod schema',
);
const DeclaredModuleSchema = z.object({
  documentBlockSchemas: z
    .record(z.string(), SchemaShape)
    .superRefine((schemas, context) => {
      for (const name of Object.keys(schemas)) {
        if (name.startsWith(RETIRED_BASE_PREFIX)) {
          context.addIssue({
            code: 'custom',
            path: [name],
            message: 'must not use the retired "base-" prefix',
          });
        } else if (isKnownDocumentBlock(name)) {
          context.addIssue({
            code: 'custom',
            path: [name],
            message: 'is a block this package defines',
          });
        } else if (name === 'records') {
          context.addIssue({
            code: 'custom',
            path: [name],
            message: 'is reserved for generic hyphenated records blocks',
          });
        } else if (!CUSTOM_BLOCK_NAME_PATTERN.test(name)) {
          context.addIssue({
            code: 'custom',
            path: [name],
            message: 'must be lowercase ASCII letters, digits, and single hyphens',
          });
        }
      }
    }),
});

/**
 * The blocks a project defines itself: `documentBlockSchemas` of the module its passport names in
 * `rules.documentBlocks.schemas`. Nothing declared is nothing added; a module that is not there,
 * does not load or exports something else is refused by name, never passed over.
 */
export async function declaredDocumentBlocks(
  root: string,
  passport: Passport | null,
): Promise<Readonly<Record<string, z.ZodType>>> {
  const declared = passport?.rules?.documentBlocks?.schemas;
  if (declared === undefined) return {};
  const said = `${PASSPORT_FILE} rules.documentBlocks.schemas (${declared})`;
  let loaded: unknown;
  try {
    const [home, file] = await Promise.all([
      realpath(root),
      realpath(path.join(root, declared)),
    ]);
    if (!file.startsWith(home + path.sep)) throw new Error('it leaves the repository');
    // load-on-demand: the passport of the project names the module.
    loaded = await loadOnDemand(() => import(pathToFileURL(file).href));
  } catch (cause) {
    throw new Error(
      `${said} cannot be loaded: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const parsed = DeclaredModuleSchema.safeParse(loaded);
  if (!parsed.success)
    throw new Error(
      `${said} must export documentBlockSchemas, a record of lowercase block names (without the retired "base-" prefix) to Zod schemas: ${z.prettifyError(parsed.error)}`,
    );
  return parsed.data.documentBlockSchemas;
}
