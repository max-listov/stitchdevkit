import path from 'node:path';
import type { z } from 'zod';
import type { QualityScanSchema } from './passport-rules-schema.ts';
import { collectSourceFiles } from './semantic-policy.ts';
import { isUnder, placeSource } from './source-folders.ts';

export type QualityScan = z.infer<typeof QualityScanSchema>;

interface UndeclaredSource {
  readonly findings: readonly string[];
  /** Files beside the declared folders, which no folder of their own could declare. */
  readonly single: readonly string[];
}

/** Enough names to recognise the folder; the count says the rest. */
const NAMED_FILES = 3;

/** The deepest folder that holds all the files, so that an exception made of it hides nothing else. */
function commonFolder(files: readonly string[]): string {
  const [first = '', ...others] = files;
  let folder = path.posix.dirname(first);
  while (!others.every((file) => isUnder(file, folder)))
    folder = path.posix.dirname(folder);
  return folder;
}

/**
 * The folders with TypeScript the repository did not declare. The semantic scan and the TypeScript
 * coverage read `rules.scan.roots` and nothing else, so a folder nobody added to it is green in every
 * check however red it is in an editor.
 */
export async function inspectUndeclaredSource(
  root: string,
  scan: QualityScan,
): Promise<UndeclaredSource> {
  const clean = (folder: string) => path.posix.normalize(folder).replace(/\/$/, '');
  const roots = scan.roots.map(clean);
  const exceptions = (scan.outside ?? []).map((entry) => clean(entry.path));
  const files = (await collectSourceFiles([root]))
    .map((file) => path.relative(root, file).split(path.sep).join('/'))
    .sort();
  const folders = new Map<string, string[]>();
  const single: string[] = [];
  for (const file of files) {
    const placement = placeSource(file, { roots, outside: exceptions });
    if (placement.kind === 'single') single.push(file);
    if (placement.kind !== 'undeclared') continue;
    const known = folders.get(placement.folder);
    if (known) known.push(file);
    else folders.set(placement.folder, [file]);
  }
  const findings = [...folders].map(([highest, inside]) => {
    const folder = inside[0] === highest ? highest : commonFolder(inside);
    const names = inside.slice(0, NAMED_FILES).join(', ');
    const more = inside.length > NAMED_FILES ? ', …' : '';
    return `${folder}: ${inside.length} TypeScript file(s) outside rules.scan.roots, so no check reads them (${names}${more}); add the folder to rules.scan.roots of .passport.json, or to rules.scan.outside with the reason`;
  });
  for (const exception of exceptions) {
    const excuses = files.some(
      (file) =>
        isUnder(file, exception) && !roots.some((declared) => isUnder(file, declared)),
    );
    if (!excuses)
      findings.push(
        `${exception}: rules.scan.outside of .passport.json excludes no TypeScript here; remove the entry`,
      );
  }
  return { findings, single };
}
