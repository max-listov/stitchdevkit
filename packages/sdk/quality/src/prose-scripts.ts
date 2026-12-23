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

const GIT_LIST_MAX_BYTES = 32 * 1024 * 1024;
const GIT_BLOB_MAX_BYTES = 64 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

/** Quoted code is not prose: a word of a dictionary is named in a document this way. */
const INLINE_CODE = /`[^`]*`/g;

const DOCUMENT = /\.(?:md|mdx|markdown|txt|rst)$/i;
/** A document kept for a test is its data, whatever it says. */
const SAMPLE = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata)\//i;
const FENCE = /^\s*(?:```|~~~)/;
const HASH_COMMENTS =
  /\.(?:sh|bash|zsh|ya?ml|toml|py|rb|conf|ini|service|env)$|(?:^|\/)(?:Dockerfile|Makefile|\.[\w-]*ignore)$/i;
const HASH_COMMENT = /(?:^|\s)#(.*)$/;
const LINE_COMMENT = /(?:^|\s)\/\/(.*)$/;

const ProseScriptsFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
});
type ProseScriptsFinding = z.infer<typeof ProseScriptsFindingSchema>;

const ProseScriptsReportSchema = z.strictObject({
  schema: z.literal('prose-scripts/v1'),
  status: z.enum(['clean', 'violations']),
  checkedFiles: z.number().int().nonnegative(),
  findings: z.array(ProseScriptsFindingSchema),
});
export type ProseScriptsReport = z.infer<typeof ProseScriptsReportSchema>;

/** How words are told apart by the scripts a repository declares. */
interface DeclaredScripts {
  /** A word of any other script; one letter is a symbol more often than a word. */
  readonly foreign: RegExp;
  readonly own: RegExp;
}

export function declaredScripts(scripts: readonly string[]): DeclaredScripts {
  const own = scripts.map((script) => `\\p{Script=${script}}`).join('');
  return {
    foreign: new RegExp(
      `[^\\P{L}${own}\\p{Script=Common}\\p{Script=Inherited}]{2,}`,
      'gu',
    ),
    own: new RegExp(`[${own}]+`, 'gu'),
  };
}

/** Written in another language: more words of other scripts than of the declared ones. */
function isForeignProse(text: string, scripts: DeclaredScripts): boolean {
  const prose = text.replace(INLINE_CODE, ' ');
  const foreign = prose.match(scripts.foreign)?.length ?? 0;
  return foreign > 0 && foreign > (prose.match(scripts.own)?.length ?? 0);
}

/** The lines of a document a person reads; an example in a fence is not one of them. */
function documentProse(lines: readonly string[]): string[] {
  let fenced = false;
  return lines.map((line) => {
    if (!FENCE.test(line)) return fenced ? '' : line;
    fenced = !fenced;
    return '';
  });
}

/** What the comments of a source say, line by line; everything else of a line is data. */
function commentProse(lines: readonly string[], hash: boolean): string[] {
  if (hash) return lines.map((line) => HASH_COMMENT.exec(line)?.[1] ?? '');
  let closing: string | null = null;
  return lines.map((line) => {
    if (closing === null) {
      const opened = /^\s*(\/\*|<!--)(.*)$/.exec(line);
      if (!opened) return LINE_COMMENT.exec(line)?.[1] ?? '';
      closing = opened[1] === '/*' ? '*/' : '-->';
    }
    const end = line.indexOf(closing);
    if (end === -1) return line;
    closing = null;
    return line.slice(0, end);
  });
}

/** The lines of `text`, from 1, that a person reads and that are not in the declared scripts. */
export function foreignProseLines(
  file: string,
  text: string,
  scripts: DeclaredScripts,
): number[] {
  const document = DOCUMENT.test(file);
  if (document && SAMPLE.test(file)) return [];
  const lines = text.split('\n');
  const prose = document
    ? documentProse(lines)
    : commentProse(lines, HASH_COMMENTS.test(file));
  return prose.flatMap((line, index) =>
    isForeignProse(line, scripts) ? [index + 1] : [],
  );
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
      'prose-scripts-git-required',
      `prose-scripts-git-required: ${root} is not a Git repository, so nothing is staged in it`,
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
      'prose-scripts-staged-unreadable',
      `prose-scripts-staged-unreadable: ${file} cannot be read from the index`,
    );
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)
    ? null
    : new TextDecoder().decode(bytes);
}

/**
 * Read what a repository says to a person, its documents and comments, and report the lines that are
 * in none of the scripts it declares (`rules.proseScripts`). A repository that declares none is never
 * asked: which language a project is written in is the choice of whoever writes it. Data is not
 * judged: a string, a test sample or a dictionary may hold any letters.
 */
export async function inspectProseScripts(input: {
  root: string;
  /** Unicode names of the scripts, such as `Latin` or `Han`. */
  scripts: readonly string[];
  /** Only these files, relative to the root. */
  paths?: readonly string[];
  /** Read what is staged instead of the working tree, which is what a commit hook asks about. */
  staged?: boolean;
}): Promise<ProseScriptsReport> {
  const root = await realpath(path.resolve(input.root));
  const files =
    input.paths?.map((file) =>
      path.relative(root, path.resolve(root, file)).replaceAll('\\', '/'),
    ) ?? (await listedFiles(root, input.staged === true));
  const scripts = declaredScripts(input.scripts);
  const findings: ProseScriptsFinding[] = [];
  let checkedFiles = 0;
  for (const file of [...new Set(files)].sort()) {
    const absolute = path.resolve(root, file);
    if (input.staged !== true) {
      const found = await lstatOrNull(absolute);
      if (found === null && input.paths !== undefined)
        throw new CodedError(
          'prose-scripts-path-missing',
          `prose-scripts-path-missing: ${file} does not exist`,
        );
      /* A file deleted from the working tree, a link and a submodule hold no text of their own. */
      if (!found?.isFile()) continue;
    }
    const text =
      input.staged === true
        ? await stagedText(root, file)
        : await readTextIfNotBinary(absolute);
    if (text === null) continue;
    checkedFiles += 1;
    for (const line of foreignProseLines(file, text, scripts))
      findings.push({ file, line });
  }
  return ProseScriptsReportSchema.parse({
    schema: 'prose-scripts/v1',
    status: findings.length === 0 ? 'clean' : 'violations',
    checkedFiles,
    findings,
  });
}
