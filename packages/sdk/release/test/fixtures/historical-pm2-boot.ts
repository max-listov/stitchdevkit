import path from 'node:path';
import { z } from 'zod';
import { RelativePathSchema } from '../../src/contract/paths.ts';

const HistoricalBootSchema = z.strictObject({
  executable: RelativePathSchema,
  cwd: RelativePathSchema,
  interpreter: z
    .string()
    .min(1)
    .refine((value) => path.isAbsolute(value) || /^[a-zA-Z0-9_.-]+$/.test(value))
    .optional(),
  args: z.array(z.string()).max(256),
  interpreterArgs: z.array(z.string()).max(256),
});
const HistoricalBootDeclarationSchema = z.record(z.string().min(1), HistoricalBootSchema);
type HistoricalBootDeclaration = z.infer<typeof HistoricalBootDeclarationSchema>;

const ArgsSchema = z.union([z.array(z.string()), z.string()]).optional();
function vector(input: z.infer<typeof ArgsSchema>): string[] {
  if (input === undefined) return [];
  if (Array.isArray(input)) return input;
  if (/["'\\]/.test(input))
    throw new Error('Historical PM2 quoted arguments need an explicit argv declaration');
  return input.trim() ? input.trim().split(/\s+/) : [];
}

/** Only exact-source boot fields are emitted; ecosystem env values never become an allowlist. */
export function describeHistoricalPm2(
  input: unknown,
  releaseRoot: string,
): HistoricalBootDeclaration {
  const ecosystem = z
    .object({
      apps: z.array(
        z.object({
          name: z.string().min(1),
          script: z.string().min(1),
          cwd: z.string().min(1),
          interpreter: z.string().min(1).optional(),
          args: ArgsSchema,
          interpreter_args: ArgsSchema,
        }),
      ),
    })
    .parse(input);
  const result: HistoricalBootDeclaration = {};
  /* PM2 starts a relative script from the app's cwd, so that is where the executable is. */
  for (const app of ecosystem.apps) {
    if (Object.hasOwn(result, app.name))
      throw new Error('Historical PM2 process is duplicated');
    result[app.name] = HistoricalBootSchema.parse({
      executable: path.relative(
        releaseRoot,
        path.resolve(releaseRoot, app.cwd, app.script),
      ),
      cwd: path.relative(releaseRoot, path.resolve(releaseRoot, app.cwd)) || '.',
      ...(app.interpreter && app.interpreter !== 'none'
        ? { interpreter: app.interpreter }
        : {}),
      args: vector(app.args),
      interpreterArgs: vector(app.interpreter_args),
    });
  }
  return result;
}
