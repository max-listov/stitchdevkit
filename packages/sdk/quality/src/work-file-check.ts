import path from 'node:path';
import { z } from 'zod';
import { readMarkdownTargets } from './document-media-files.ts';
import { documentPassportAt } from './document-passport.ts';
import { isWorkFile, readWorkFile } from './work-file.ts';

/** What is wrong in the header of a work. Only an `error` fails the check. */
export const WorkFileFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  level: z.enum(['error', 'warning']),
  code: z.string().min(1),
  message: z.string().min(1),
});
export type WorkFileFinding = z.infer<typeof WorkFileFindingSchema>;

/** Why a work does not belong into the repository of a file, or `null` where it may lie. */
async function misplaced(file: string): Promise<string | null> {
  const governing = await documentPassportAt(file);
  if (governing === null || governing.passport.identity.policy === 'own-private')
    return null;
  return 'a work lies in a private working repository, and others read this one: move the file into the private one of the project';
}

/** The works among the documents of a repository, each with everything that is wrong in its header. */
export async function inspectWorkFiles(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<{ works: number; findings: WorkFileFinding[] }> {
  const works = (await readMarkdownTargets(input)).filter(({ content }) =>
    isWorkFile(content),
  );
  const findings = await Promise.all(
    works.map(async ({ absolute, file, content }): Promise<WorkFileFinding[]> => {
      const reason = await misplaced(path.resolve(absolute));
      if (reason !== null)
        return [
          { file, line: 1, level: 'error', code: 'work-misplaced', message: reason },
        ];
      return readWorkFile(content).problems.map(({ line, level, code, text }) => ({
        file,
        line,
        level,
        code,
        message: text,
      }));
    }),
  );
  return { works: works.length, findings: findings.flat() };
}

export const formatWorkFileFinding = (finding: WorkFileFinding): string =>
  `${finding.file}:${finding.line} ${finding.level}: ${finding.message}`;
