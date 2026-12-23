import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../src/coded-error.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import {
  decodeNullSeparated,
  readTextIfNotBinary,
  walkPlainTree,
} from './repository-text.ts';

/** The rule's name in `rules.deferred`. */
export const ENGLISH_TEXT_RULE = 'english-text';

const GIT_LIST_MAX_BYTES = 32 * 1024 * 1024;
const GIT_BLOB_MAX_BYTES = 64 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

/**
 * A letter of a script other than Latin. Marks, digits, punctuation and symbols are no language, and
 * neither is a letter no script owns (the information sign, the micro sign): every alphabet a person
 * writes in is a script of its own.
 */
const FOREIGN_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

const EnglishTextFindingSchema = z.strictObject({
  file: z.string().min(1),
  /** From 1; `null` when the letter is in the name of the file. */
  line: z.number().int().positive().nullable(),
  /** The first letter found there, as `U+0416`. */
  letter: z.string().regex(/^U\+[0-9A-F]{4,6}$/),
});
type EnglishTextFinding = z.infer<typeof EnglishTextFindingSchema>;

const EnglishTextReportSchema = z.strictObject({
  schema: z.literal('english-text/v1'),
  status: z.enum(['clean', 'violations']),
  checkedFiles: z.number().int().nonnegative(),
  findings: z.array(EnglishTextFindingSchema),
  /** Places `rules.englishText.allow` names that hold no text in another language. */
  idle: z.array(z.string().min(1)),
});
export type EnglishTextReport = z.infer<typeof EnglishTextReportSchema>;

function foreignLetter(text: string): string | null {
  const letter = FOREIGN_LETTER.exec(text)?.[0];
  return letter === undefined
    ? null
    : `U+${(letter.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/** Every line of `text` that holds a letter of another script. */
export function foreignLines(text: string): { line: number; letter: string }[] {
  return text.split('\n').flatMap((line, index) => {
    const letter = foreignLetter(line);
    return letter === null ? [] : [{ line: index + 1, letter }];
  });
}

/** The files to read: those staged, those Git lists, or every file of a tree without Git. */
async function listedFiles(root: string, staged: boolean): Promise<string[]> {
  const listed = await gitQuery(
    root,
    staged
      ? ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z']
      : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LIST_MAX_BYTES,
  );
  if (listed !== null) return decodeNullSeparated(listed);
  if (staged)
    throw new CodedError(
      'english-text-git-required',
      `english-text-git-required: ${root} is not a Git repository, so nothing is staged in it`,
    );
  const files: string[] = [];
  await walkPlainTree(root, '', files);
  return files;
}

/** The staged bytes of a file as text; `null` for a binary one. */
async function stagedText(root: string, file: string): Promise<string | null> {
  const bytes = await gitQuery(
    root,
    ['cat-file', 'blob', `:${file}`],
    GIT_BLOB_MAX_BYTES,
  );
  if (bytes === null)
    throw new CodedError(
      'english-text-staged-unreadable',
      `english-text-staged-unreadable: ${file} cannot be read from the index`,
    );
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)
    ? null
    : new TextDecoder().decode(bytes);
}

/**
 * A repository everybody reads is written in English: refuse a letter of any script but Latin in the
 * text files Git lists, tracked or not yet, and in their names. What Git ignores is no source and a
 * binary is passed over. Text another language is the subject of (a dictionary, a catalog of
 * translations) lives in a place the passport names with a reason, `rules.englishText.allow`; a place
 * that holds no such text any more is reported, so an allowance does not outlive its reason.
 */
export async function inspectEnglishText(input: {
  root: string;
  /** Only these files, relative to the root. */
  paths?: readonly string[];
  /** Read what is staged instead of the working tree, which is what a commit hook asks about. */
  staged?: boolean;
  /** Files and directories that hold another language on purpose, relative to the root. */
  allow?: readonly string[];
}): Promise<EnglishTextReport> {
  const root = await realpath(path.resolve(input.root));
  const files =
    input.paths?.map((file) =>
      path.relative(root, path.resolve(root, file)).replaceAll('\\', '/'),
    ) ?? (await listedFiles(root, input.staged === true));
  const allow = input.allow ?? [];
  const allowedBy = (file: string) =>
    allow.find((entry) => file === entry || file.startsWith(`${entry}/`));
  const used = new Set<string>();
  const findings: EnglishTextFinding[] = [];
  let checkedFiles = 0;
  for (const file of [...new Set(files)].sort()) {
    const absolute = path.resolve(root, file);
    if (input.staged !== true) {
      const found = await lstatOrNull(absolute);
      if (found === null && input.paths !== undefined)
        throw new CodedError(
          'english-text-path-missing',
          `english-text-path-missing: ${file} does not exist`,
        );
      /* A file deleted from the working tree, a link and a submodule hold no text of their own. */
      if (!found?.isFile()) continue;
    }
    const named = foreignLetter(file);
    const held: EnglishTextFinding[] =
      named === null ? [] : [{ file, line: null, letter: named }];
    const text =
      input.staged === true
        ? await stagedText(root, file)
        : await readTextIfNotBinary(absolute);
    if (text !== null) {
      checkedFiles += 1;
      for (const { line, letter } of foreignLines(text))
        held.push({ file, line, letter });
    }
    const allowed = allowedBy(file);
    if (allowed === undefined) findings.push(...held);
    else if (held.length > 0) used.add(allowed);
  }
  /* A partial read cannot tell that a place is empty; the whole tree can. */
  const whole = input.paths === undefined && input.staged !== true;
  const idle = whole ? allow.filter((entry) => !used.has(entry)) : [];
  return EnglishTextReportSchema.parse({
    schema: 'english-text/v1',
    status: findings.length === 0 && idle.length === 0 ? 'clean' : 'violations',
    checkedFiles,
    findings,
    idle,
  });
}
