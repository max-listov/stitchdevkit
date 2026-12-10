import { z } from 'zod';
import { RequestedComponentsSchema } from '../plan/component-selection.ts';

const PlanRequestSchema = z
  .strictObject({
    mode: z.enum(['direct', 'local']).default('direct'),
    forceFull: z.boolean().default(false),
    components: RequestedComponentsSchema.optional(),
    contentOverwriteScopes: z.array(z.string().regex(/^[a-z0-9-]+$/)).optional(),
    dirty: z.boolean().default(false),
    out: z.string().min(1).optional(),
  })
  .refine(
    (request) => !(request.components && request.forceFull),
    'an explicit set cannot combine with --force-full',
  );
type PlanRequest = z.infer<typeof PlanRequestSchema>;

/** Arguments of `deploy.ts plan`: the deploy intent flags plus an output file. */
export function parsePlanRequest(argv: string[]): PlanRequest {
  let forceFull = false;
  const components: string[] = [];
  let out: string | undefined;
  let local = false;
  let dirty = false;
  const contentOverwriteScopes: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--force-full') forceFull = true;
    else if (argument === '--local') local = true;
    else if (argument === '--dirty') dirty = true;
    else if (
      argument === '--component' ||
      argument === '--out' ||
      argument === '--content-overwrite'
    ) {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} requires a value`);
      if (argument === '--component') components.push(value);
      else if (argument === '--content-overwrite') contentOverwriteScopes.push(value);
      else out = value;
      index += 1;
    } else {
      throw new Error(`Unknown plan option: ${argument}`);
    }
  }
  return PlanRequestSchema.parse({
    mode: local ? 'local' : 'direct',
    forceFull,
    ...(components.length > 0 ? { components: [...new Set(components)].sort() } : {}),
    dirty,
    ...(contentOverwriteScopes.length > 0
      ? { contentOverwriteScopes: [...new Set(contentOverwriteScopes)].sort() }
      : {}),
    ...(out ? { out } : {}),
  });
}
