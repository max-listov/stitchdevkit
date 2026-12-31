import path from 'node:path';
import { z } from 'zod';

/** What a step of `devkit doc check` says: how many documents were read, and which have something to fix. */
export const DocCheckStepOutputSchema = z.strictObject({
  findings: z.number().int().nonnegative(),
  said: z.string(),
  wrong: z.number().int().nonnegative(),
  documents: z.array(
    z.strictObject({
      /** The whole path. */
      file: z.string(),
      findings: z.number().int().positive(),
      /** What is wrong with it first. */
      message: z.string(),
    }),
  ),
});

export function docCheckStepOutput(
  root: string,
  checked: number,
  findings: readonly { readonly file: string; readonly message: string }[],
): z.infer<typeof DocCheckStepOutputSchema> {
  const documents = new Map<
    string,
    { file: string; findings: number; message: string }
  >();
  for (const { file, message } of findings) {
    const known = documents.get(file);
    if (known === undefined)
      documents.set(file, { file: path.resolve(root, file), findings: 1, message });
    else known.findings += 1;
  }
  const wrong = documents.size;
  return {
    findings: findings.length,
    said: `${checked} checked, ${wrong === 0 ? 'nothing to fix' : `${wrong} to fix`}`,
    wrong,
    documents: [...documents.values()],
  };
}
