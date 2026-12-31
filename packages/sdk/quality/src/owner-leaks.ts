import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../src/coded-error.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import {
  compilePrivateAllowPathMatcher,
  compilePrivateNamesMatcher,
  findOwnerHomePathInLine,
  loadPrivateNamesFiles,
  maskDeclaredRepositoryMetadata,
  OWNER_HOME_PATH_EXEMPTION,
  OWNER_HOME_PATH_EXEMPTION_ONLY_LINE,
} from './owner-leaks-patterns.ts';
import {
  decodeNullSeparated,
  readFileText,
  unreadByName,
  walkPlainTree,
} from './repository-text.ts';

const GIT_LS_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** Environment variable naming an optional external private-names dictionary file. */
export const DEVKIT_PRIVATE_NAMES_ENV = 'DEVKIT_PRIVATE_NAMES';

const OwnerLeakFindingKindSchema = z.enum(['owner-home-path', 'private-name']);

const OwnerLeakFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  kind: OwnerLeakFindingKindSchema,
  match: z.string().min(1),
});
export type OwnerLeakFinding = z.infer<typeof OwnerLeakFindingSchema>;

const OwnerLeaksReportSchema = z.strictObject({
  schema: z.literal('owner-leaks/v1'),
  status: z.enum(['clean', 'violations']),
  checkedFiles: z.number().int().nonnegative(),
  ownerHomePathEnabled: z.boolean(),
  privatePatternCount: z.number().int().nonnegative(),
  findings: z.array(OwnerLeakFindingSchema),
  /** The files nobody read, with the reason. A binary file is among them only when it was named. */
  unread: z.array(z.strictObject({ file: z.string().min(1), why: z.string().min(1) })),
});
export type OwnerLeaksReport = z.infer<typeof OwnerLeaksReportSchema>;

interface Candidates {
  readonly files: string[];
  /** The files named one by one: a binary one among them is said too. */
  readonly named: ReadonlySet<string>;
  readonly unread: { file: string; why: string }[];
}

/** What Git calls a file of the tree, with the new ones; `null` where no Git answers. */
async function listedByGit(root: string): Promise<string[] | null> {
  const listed = await gitQuery(
    root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LS_MAX_OUTPUT_BYTES,
  );
  if (listed === null) return null;
  const files: string[] = [];
  for (const file of new Set(decodeNullSeparated(listed))) {
    if (file.split('/').includes('node_modules')) continue;
    if ((await lstatOrNull(path.join(root, file)))?.isFile()) files.push(file);
  }
  return files;
}

/** The files of one directory: those of Git, and by a walk where it has none there. */
async function filesUnder(
  root: string,
  directory: string,
  listed: readonly string[] | null,
): Promise<string[]> {
  const own = (listed ?? []).filter(
    (file) => directory === '' || file.startsWith(`${directory}/`),
  );
  if (own.length > 0) return own;
  const walked: string[] = [];
  await walkPlainTree(root, directory, walked);
  return walked;
}

/** The files a caller named. What is named and not read is said with the reason, and never left out. */
async function namedFiles(root: string, paths: readonly string[]): Promise<Candidates> {
  const files: string[] = [];
  const named = new Set<string>();
  const unread: Candidates['unread'] = [];
  let listed: string[] | null | undefined;
  for (const raw of paths) {
    const resolved = path.resolve(root, raw);
    const info = await lstatOrNull(resolved);
    if (info === null) {
      throw new CodedError(
        'owner-leaks-path-missing',
        `owner-leaks-path-missing: path does not exist: ${raw}`,
      );
    }
    const relative = path.relative(root, resolved).replaceAll('\\', '/');
    if (info.isDirectory()) {
      if (listed === undefined) listed = await listedByGit(root);
      const found = await filesUnder(root, relative, listed);
      files.push(...found);
      if (found.length === 0)
        unread.push({ file: relative || '.', why: 'no file of the source in it' });
    } else if (info.isSymbolicLink()) {
      unread.push({ file: relative, why: 'a link: name the file it leads to' });
    } else {
      files.push(relative);
      named.add(relative);
    }
  }
  return { files, named, unread };
}

async function scannedFiles(
  root: string,
  scanRoots: readonly string[],
): Promise<Candidates> {
  const roots = scanRoots.map((entry) => entry.replaceAll('\\', '/').replace(/\/+$/, ''));
  const listed = await listedByGit(root);
  if (listed !== null) {
    const files = listed.filter(
      (file) =>
        roots.length === 0 ||
        roots.some(
          (prefix) => prefix === '.' || file === prefix || file.startsWith(`${prefix}/`),
        ),
    );
    return { files, named: new Set(), unread: [] };
  }
  const files: string[] = [];
  for (const scanRoot of roots.length === 0 ? ['.'] : roots) {
    const info = await lstatOrNull(path.join(root, scanRoot));
    if (info?.isDirectory())
      await walkPlainTree(root, scanRoot === '.' ? '' : scanRoot, files);
    else if (info?.isFile()) files.push(scanRoot);
  }
  return { files, named: new Set(), unread: [] };
}

async function collectCandidateFiles(input: {
  root: string;
  scanRoots?: readonly string[];
  paths?: readonly string[];
}): Promise<Candidates> {
  const { files, named, unread } =
    input.paths === undefined
      ? await scannedFiles(input.root, input.scanRoots ?? [])
      : await namedFiles(input.root, input.paths);
  const read: string[] = [];
  for (const file of [...new Set(files)].sort()) {
    const why = unreadByName(file);
    if (why === null) read.push(file);
    else unread.push({ file, why });
  }
  return { files: read, named, unread };
}

/**
 * Scan repository files for structural owner home paths (`owner-home-path`) and, when external
 * private-names dictionaries are supplied, for private words and `prefix:` substrings
 * (`private-name`), honoring `allow:` path rules and declared repository metadata lines.
 */
export async function inspectOwnerLeaks(input: {
  root: string;
  scanRoots?: readonly string[];
  paths?: readonly string[];
  checkOwnerHomePath?: boolean;
  privateNamesFile?: string;
  privateNamesFiles?: readonly string[];
  allowedRepositoryIds?: readonly string[];
}): Promise<OwnerLeaksReport> {
  const realRoot = await realpath(path.resolve(input.root));
  const checkOwnerHomePath = input.checkOwnerHomePath ?? true;
  const dictionaryPaths = [
    ...(input.privateNamesFile === undefined
      ? []
      : [path.resolve(input.privateNamesFile)]),
    ...(input.privateNamesFiles ?? []).map((entry) => path.resolve(entry)),
  ];
  const parsedPrivate =
    dictionaryPaths.length > 0 ? await loadPrivateNamesFiles(dictionaryPaths) : null;
  const privatePatternCount =
    parsedPrivate === null
      ? 0
      : parsedPrivate.words.length + parsedPrivate.prefixes.length;
  const matchPrivate =
    parsedPrivate === null ? null : compilePrivateNamesMatcher(parsedPrivate);
  const isAllowedPrivatePath = compilePrivateAllowPathMatcher(parsedPrivate?.allowPaths);
  const allowedRepositoryIds = input.allowedRepositoryIds ?? [];

  const { files, named, unread } = await collectCandidateFiles({
    root: realRoot,
    ...(input.scanRoots === undefined ? {} : { scanRoots: input.scanRoots }),
    ...(input.paths === undefined ? {} : { paths: input.paths }),
  });

  const findings: OwnerLeakFinding[] = [];
  let checkedFiles = 0;
  for (const rel of files) {
    const content = await readFileText(path.join(realRoot, rel));
    if ('unread' in content) {
      if (content.unread !== 'binary' || named.has(rel))
        unread.push({ file: rel, why: content.unread });
      continue;
    }
    const { text } = content;
    checkedFiles += 1;
    const lines = text.split(/\r?\n/);
    const skipPrivateForFile = matchPrivate !== null && isAllowedPrivatePath(rel);
    const exemptionLines = new Set<number>();
    const usedExemptions = new Set<number>();
    if (checkOwnerHomePath) {
      for (let index = 0; index < lines.length; index += 1) {
        if (OWNER_HOME_PATH_EXEMPTION.test(lines[index] ?? '')) {
          exemptionLines.add(index);
        }
      }
    }
    for (let index = 0; index < lines.length; index += 1) {
      const lineText = lines[index] ?? '';
      if (checkOwnerHomePath) {
        const homeHit = findOwnerHomePathInLine(lineText);
        if (homeHit !== null) {
          if (exemptionLines.has(index)) {
            usedExemptions.add(index);
          } else if (
            index > 0 &&
            exemptionLines.has(index - 1) &&
            OWNER_HOME_PATH_EXEMPTION_ONLY_LINE.test(lines[index - 1] ?? '')
          ) {
            usedExemptions.add(index - 1);
          } else {
            findings.push({
              file: rel,
              line: index + 1,
              kind: 'owner-home-path',
              match: homeHit,
            });
          }
        }
      }
      if (matchPrivate !== null && !skipPrivateForFile) {
        const candidateLine = maskDeclaredRepositoryMetadata(
          rel,
          lineText,
          allowedRepositoryIds,
        );
        const privateHit = matchPrivate(candidateLine);
        if (privateHit !== null) {
          findings.push({
            file: rel,
            line: index + 1,
            kind: 'private-name',
            match: privateHit,
          });
        }
      }
    }
    for (const exemptIndex of exemptionLines) {
      if (!usedExemptions.has(exemptIndex)) {
        findings.push({
          file: rel,
          line: exemptIndex + 1,
          kind: 'owner-home-path',
          match: 'idle owner-home-path: exemption',
        });
      }
    }
  }

  return OwnerLeaksReportSchema.parse({
    schema: 'owner-leaks/v1',
    status: findings.length === 0 ? 'clean' : 'violations',
    checkedFiles,
    ownerHomePathEnabled: checkOwnerHomePath,
    privatePatternCount,
    findings,
    unread: unread.sort((left, right) => left.file.localeCompare(right.file)),
  });
}
