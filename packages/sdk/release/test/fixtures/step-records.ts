import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { currentProcessEnvironment } from '../../../src/command.ts';

export const DEVKIT_CLI = path.resolve(import.meta.dir, '../../src/devkit-cli.ts');

const StepRecordSchema = z.looseObject({
  id: z.string(),
  at: z.string(),
  state: z.string(),
  program: z.string().optional(),
  title: z.string().optional(),
  operation: z.string().optional(),
  name: z.unknown().optional(),
  reads: z.boolean().optional(),
  place: z.string().optional(),
  main: z.unknown().optional(),
  code: z.string().nullable().optional(),
  reason: z.string().optional(),
  durationMs: z.number().optional(),
  pid: z.number().optional(),
  parent: z.number().optional(),
  result: z
    .looseObject({
      kind: z.string(),
      items: z.array(z.record(z.string(), z.unknown())).optional(),
      total: z.number().optional(),
    })
    .optional(),
});
type StepRecord = z.infer<typeof StepRecordSchema>;

/** The lines the commands of a test added to `file`. */
export async function readStepLines(file: string): Promise<StepRecord[]> {
  const exists = await Bun.file(file).exists();
  if (!exists) return [];
  const raw = await readFile(file, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => StepRecordSchema.parse(JSON.parse(line)));
}

export function buildEnvironment(
  stepsFile: string | null,
  extra: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(currentProcessEnvironment())) {
    /* A command of a test writes no steps, so one whose steps are the subject is not told it is one. */
    if (value !== undefined && key !== 'STITCHKIT_STEPS' && key !== 'NODE_ENV')
      result[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  if (stepsFile !== null) result.STITCHKIT_STEPS = stepsFile;
  return result;
}

export function runDevkit(
  args: readonly string[],
  cwd: string,
  stepsFile: string | null,
  extraEnv: Readonly<Record<string, string | undefined>> = {},
) {
  return runProcess(['bun', '--no-env-file', DEVKIT_CLI, ...args], cwd, {
    exact: true,
    environment: buildEnvironment(stepsFile, extraEnv),
  });
}
