import { lstat, opendir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ambientEnvironmentWith, commandText, runFiniteCommand } from '../command.ts';
import { isMissing } from '../fs-presence.ts';

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);
const MAX_SCANNED_BYTES = 2 * 1024 * 1024;
/** One deadline for listing and reading a consumer's files, however large its tree. */
export const CONSUMER_SCAN_TIMEOUT_MS = 5 * 60_000;
/** A tree of a few hundred thousand paths lists well inside this; past it the listing refuses. */
const GIT_LIST_MAX_BYTES = 64 * 1024 * 1024;

export interface CandidateReader {
  /** The entry itself, not what a link points at: only a regular file is a candidate. */
  stat(file: string): Promise<{ size: number; isFile(): boolean }>;
  head(file: string): Promise<Uint8Array>;
  text(file: string): Promise<string>;
}

export const candidateReader: CandidateReader = {
  stat: lstat,
  async head(file) {
    return new Uint8Array(await Bun.file(file).slice(0, 1024).arrayBuffer());
  },
  text: (file) => readFile(file, 'utf8'),
};

/** Read one enumerated candidate without turning a concurrent removal into an update failure. */
export async function readCandidate(
  file: string,
  reader: CandidateReader = candidateReader,
): Promise<string | null> {
  try {
    const entry = await reader.stat(file);
    if (!entry.isFile() || entry.size > MAX_SCANNED_BYTES) return null;
    if ((await reader.head(file)).includes(0)) return null;
    return reader.text(file);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Every file of the consumer's tree except `.git`, `node_modules` and the paths in `skipped`. */
export async function* walkConsumerFiles(
  root: string,
  skipped: ReadonlySet<string> = new Set(),
): AsyncGenerator<string> {
  const identity = await stat(root);
  yield* walkDirectory(root, skipped, false);
  const current = await stat(root);
  if (identity.dev !== current.dev || identity.ino !== current.ino)
    throw new Error(`consumer-scan-root-changed: ${root}`);
}

async function* walkDirectory(
  root: string,
  skipped: ReadonlySet<string>,
  enumeratedChild: boolean,
): AsyncGenerator<string> {
  const directory = await opendir(root).catch((error: unknown) => {
    // Only an already enumerated child may disappear. Root and permission failures remain real.
    if (enumeratedChild && isMissing(error)) return null;
    throw error;
  });
  if (directory === null) return;
  for await (const entry of directory) {
    const absolute = path.join(root, entry.name);
    if (skipped.has(absolute)) continue;
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      yield* walkDirectory(absolute, skipped, true);
      continue;
    }
    if (entry.isFile()) yield absolute;
  }
}

/**
 * The roots the repository itself declares are not application code: its documentation roots in
 * `.passport.json` (`layout.documentationRoots`, the list the repository's other tools already
 * read). Because `PassportSchema` forbids repeating the default `['docs']` without a reason, a
 * valid `.passport.json` (`schemaVersion: 1`) that omits `layout.documentationRoots` uses that
 * same `['docs']` default here. An absent or unreadable passport excludes nothing: the check is
 * never weakened by a guess. Read here as the one field it needs rather than through the Quality
 * reader, which this family does not depend on. A `*` stands for one whole path segment, as in the
 * declaration.
 */
const DEFAULT_DOCUMENTATION_ROOTS: readonly string[] = ['docs'];
const DeclaredRootsSchema = z.object({
  schemaVersion: z.literal(1),
  layout: z
    .object({
      documentationRoots: z
        .union([z.array(z.string()), z.object({ values: z.array(z.string()) })])
        .optional(),
    })
    .optional(),
});

async function declaredNonApplicationRoots(root: string): Promise<string[]> {
  // tolerates: a passport that is absent or unreadable declares no root; the check judges every file as before.
  const passport = await Bun.file(path.join(root, '.passport.json'))
    .json()
    .catch(() => null);
  const parsed = DeclaredRootsSchema.safeParse(passport);
  if (!parsed.success) return [];
  const declared = parsed.data.layout?.documentationRoots;
  if (declared === undefined) return [...DEFAULT_DOCUMENTATION_ROOTS];
  return Array.isArray(declared) ? declared : declared.values;
}

/** Whether `file` (relative, `/`-separated) lies under a root pattern, `*` matching one segment. */
function lieUnderRoot(file: string, pattern: string): boolean {
  const parts = file.split('/');
  const segments = pattern.split('/').filter((segment) => segment !== '');
  return (
    segments.length > 0 &&
    segments.length < parts.length &&
    segments.every((segment, index) => segment === '*' || segment === parts[index])
  );
}

/**
 * What Git keeps or would keep in `root`, relative and `/`-separated: tracked files, and untracked
 * ones that are not ignored, so an ignored directory is never enumerated however large it is. A
 * repository inside the tree, which `--others` names as one `dir/` entry, is returned apart: its
 * own Git is never run, because its configuration is not the consumer's. `null` when `root` is
 * not in a Git work tree, the one refusal that means "ask the file system instead"; any other
 * refusal of Git is an error, never an empty or partial list.
 */
export async function listGitWorkTreeFiles(
  root: string,
  options: { signal: AbortSignal; execute?: typeof runFiniteCommand },
): Promise<{ files: string[]; repositories: string[] } | null> {
  const execute = options.execute ?? runFiniteCommand;
  const result = await execute({
    argv: [
      'git',
      '-c',
      'core.fsmonitor=false',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ],
    cwd: root,
    environment: ambientEnvironmentWith({ LC_ALL: 'C' }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: GIT_LIST_MAX_BYTES } },
    timeoutMs: CONSUMER_SCAN_TIMEOUT_MS,
    signal: options.signal,
  });
  const stderr = commandText(result, 'stderr', { trim: true });
  if (result.exitCode === 128 && stderr.startsWith('fatal: not a git repository'))
    return null;
  if (result.exitCode !== 0)
    throw new Error(
      `git-list-files-failed: exit ${result.exitCode}, signal ${result.signal}\n${stderr}`,
    );
  const files = new Set<string>();
  const repositories = new Set<string>();
  for (const entry of commandText(result, 'stdout', { trim: false }).split('\0')) {
    if (entry.length === 0) continue;
    if (entry.split('/').some((part) => SKIPPED_DIRECTORIES.has(part))) continue;
    if (entry.endsWith('/')) repositories.add(entry.slice(0, -1));
    else files.add(entry);
  }
  return { files: [...files].sort(), repositories: [...repositories].sort() };
}

/**
 * The files the application keeps: what Git tracks and what it would track, ignored paths out.
 * A package manager's cache or a build output inside the project is not among them, whatever it
 * is named. `null` when there is no Git work tree to say which files those are.
 */
export async function listApplicationFiles(root: string): Promise<string[] | null> {
  const listed = await listGitWorkTreeFiles(root, {
    signal: AbortSignal.timeout(CONSUMER_SCAN_TIMEOUT_MS),
  });
  if (listed === null) return null;
  const notCode = await declaredNonApplicationRoots(root);
  return listed.files
    .filter((entry) => !notCode.some((pattern) => lieUnderRoot(entry, pattern)))
    .map((entry) => path.join(root, entry));
}

/**
 * The files of a consumer to read for references, absolute: what Git keeps or would keep, with
 * every file of a repository nested in the tree, or — outside a Git work tree — every file the
 * file system holds. A path in `skipped`, or under a directory in it, is left out; the root
 * itself is never a skipped directory, because a removed file at the root names it.
 */
export async function* consumerFiles(
  consumerRoot: string,
  skipped: ReadonlySet<string>,
  options: { signal: AbortSignal; execute?: typeof runFiniteCommand },
): AsyncGenerator<string> {
  const root = path.resolve(consumerRoot);
  const listed = await listGitWorkTreeFiles(root, options);
  if (listed === null) {
    yield* walkConsumerFiles(root, skipped);
    return;
  }
  const kept = (entry: string) => {
    const segments = entry.split('/');
    return segments.every(
      (_, index) => !skipped.has(path.join(root, ...segments.slice(0, index + 1))),
    );
  };
  for (const entry of listed.files) if (kept(entry)) yield path.join(root, entry);
  for (const repository of listed.repositories)
    if (kept(repository)) yield* walkConsumerFiles(path.join(root, repository), skipped);
}
