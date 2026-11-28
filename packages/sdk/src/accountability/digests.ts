import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { ambientEnvironmentWith, commandText, runFiniteCommand } from '../command.ts';
import { withRunScratch } from '../run-scratch.ts';
import { isLockStaging } from './gate-lock-paths.ts';
import { metadataOutput } from './support.ts';

const LISTING_ARGV: readonly [string, ...string[]] = [
  'git',
  'ls-files',
  '--cached',
  '--others',
  '--exclude-standard',
  '-z',
];
const LISTING_MAX_BYTES = 64 * 1024 * 1024;
const LISTING_TIMEOUT_MS = 60_000;

/** Writes a path's bytes as text with every byte outside printable ASCII as `\xHH`. */
function escapedPath(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes)
    text +=
      byte >= 0x20 && byte < 0x7f && byte !== 0x5c
        ? String.fromCharCode(byte)
        : `\\x${byte.toString(16).padStart(2, '0')}`;
  return text;
}

/**
 * A listing the decoder refused, read again as bytes so the refusal names each file that is
 * not UTF-8: the decoder's own error names none, and a file name is the one thing the owner can
 * act on. The decoder's error travels as the cause when every name decodes after all.
 */
async function refuseUndecodableNames(
  root: string,
  decoderError: TypeError,
): Promise<never> {
  const listing = await runFiniteCommand({
    argv: LISTING_ARGV,
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: LISTING_MAX_BYTES } },
    timeoutMs: LISTING_TIMEOUT_MS,
  });
  const strict = new TextDecoder('utf-8', { fatal: true });
  const undecodable: string[] = [];
  let start = 0;
  for (let index = 0; index <= listing.stdout.length; index += 1) {
    if (index < listing.stdout.length && listing.stdout[index] !== 0) continue;
    const name = listing.stdout.subarray(start, index);
    start = index + 1;
    try {
      strict.decode(name);
    } catch {
      undecodable.push(escapedPath(name));
    }
  }
  if (undecodable.length === 0) throw decoderError;
  const one = undecodable.length === 1;
  throw new Error(
    `source-path-not-utf8: ${undecodable.join(', ')} ${one ? 'is' : 'are'} not UTF-8; rename ${one ? 'it' : 'them'} or ignore ${one ? 'it' : 'them'} in Git`,
    { cause: decoderError },
  );
}

/** The files a gate reads: tracked and untracked, not ignored, not deleted, no lock staging. */
export async function trackedFiles(root: string): Promise<string[]> {
  let listed: Awaited<ReturnType<typeof metadataOutput>>;
  try {
    listed = await metadataOutput(LISTING_ARGV, root);
  } catch (error) {
    if (error instanceof TypeError) return refuseUndecodableNames(root, error);
    throw error;
  }
  if (listed.exitCode !== 0) throw new Error('Cannot enumerate consumer source');
  const deleted = await metadataOutput(['git', 'ls-files', '--deleted', '-z'], root);
  if (deleted.exitCode !== 0) throw new Error('Cannot enumerate deleted consumer source');
  const deletedFiles = new Set(
    deleted.output
      .split('\0')
      .filter(Boolean)
      .map((file) => file.replaceAll('\\', '/')),
  );
  return listed.output
    .split('\0')
    .filter(Boolean)
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !deletedFiles.has(file) && !isLockStaging(file))
    .sort();
}

/** Files read at once: a tree of thousands is dominated by round trips to the file system, not by hashing. */
const DIGEST_READ_BATCH = 64;

type DigestEntry = { file: string; kind: 'file' | 'symlink'; bytes: string | Uint8Array };

async function digestEntry(root: string, file: string): Promise<DigestEntry> {
  const absolute = path.join(root, file);
  const metadata = await lstat(absolute);
  if (metadata.isSymbolicLink())
    return { file, kind: 'symlink', bytes: await readlink(absolute) };
  if (metadata.isFile()) return { file, kind: 'file', bytes: await readFile(absolute) };
  throw new Error(`Consumer source entry is not a file or symlink: ${file}`);
}

/** One entry of the digest: the path, a NUL, the kind, a NUL, the bytes or the link target, a NUL. */
function foldEntry(hash: ReturnType<typeof createHash>, entry: DigestEntry): void {
  hash.update(entry.file);
  hash.update('\0');
  hash.update(`${entry.kind}\0`);
  hash.update(entry.bytes);
  hash.update('\0');
}

/**
 * The digest is one hash over the files in listing order. A batch of them is read together and
 * folded in order, so the bytes hashed, and with them the digest, are those of reading them one
 * after another; the first entry in order that cannot be read is the one that is reported.
 */
async function digestFiles(root: string, files: string[]): Promise<string> {
  const hash = createHash('sha256');
  for (let offset = 0; offset < files.length; offset += DIGEST_READ_BATCH) {
    const read = await Promise.allSettled(
      files
        .slice(offset, offset + DIGEST_READ_BATCH)
        .map((file) => digestEntry(root, file)),
    );
    for (const outcome of read) {
      if (outcome.status === 'rejected') throw outcome.reason;
      foldEntry(hash, outcome.value);
    }
  }
  return hash.digest('hex');
}

/** Digest of the whole consumer tree, minus files that describe it. */
export async function canonicalSourceDigest(input: {
  root: string;
  excludedPaths: string[];
}): Promise<string> {
  const excluded = new Set(input.excludedPaths.map((file) => file.replaceAll('\\', '/')));
  const files = (await trackedFiles(input.root)).filter((file) => !excluded.has(file));
  return digestFiles(input.root, files);
}

/** Whether a path is outside what the gate reads: lock staging, a named file or a declared pattern. */
export function gateExclusion(input: {
  excludedPaths: readonly string[];
  excludedPatterns: readonly string[];
}): (file: string) => boolean {
  const excluded = new Set(input.excludedPaths.map((file) => file.replaceAll('\\', '/')));
  const globs = input.excludedPatterns.map((pattern) => new Bun.Glob(pattern));
  return (file: string) =>
    isLockStaging(file) || excluded.has(file) || globs.some((glob) => glob.match(file));
}

/**
 * Digest of only the files that can change a gate result.
 *
 * Everything the consumer did not explicitly exclude counts, so an unclassified
 * new path invalidates reuse instead of silently riding on an old result.
 */
export async function gateInputDigest(input: {
  root: string;
  excludedPaths: string[];
  excludedPatterns: string[];
}): Promise<string> {
  const excluded = gateExclusion(input);
  const files = (await trackedFiles(input.root)).filter((file) => !excluded(file));
  return digestFiles(input.root, files);
}

/** A file of the commit below the root: its path relative to the root and its kind in git. */
type CommitEntry = { file: string; type: string };

const CANDIDATE_CHECKOUT_TIMEOUT_MS = 5 * 60_000;

/** The entries of `commit` below the root, the paths relative to the root as `ls-files` names them. */
async function commitEntries(
  root: string,
  commit: string,
): Promise<{ below: string; entries: CommitEntry[] }> {
  const prefix = await metadataOutput(['git', 'rev-parse', '--show-prefix'], root);
  if (prefix.exitCode !== 0)
    throw new Error('Cannot read where the root sits in its repository');
  const below = prefix.output.trim();
  const listed = await metadataOutput(
    ['git', 'ls-tree', '-r', '-z', '--full-name', commit],
    root,
  );
  if (listed.exitCode !== 0) throw new Error(`Cannot list the files of commit ${commit}`);
  const entries = listed.output
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const match = /^\d{6} (\w+) [0-9a-f]+\t(.*)$/su.exec(record);
      if (!match) throw new Error(`Unreadable tree entry of commit ${commit}: ${record}`);
      const [, type = '', repositoryPath = ''] = match;
      return { file: repositoryPath.slice(below.length), type };
    });
  return { below, entries };
}

/** Runs a git command of the candidate checkout under its own index, never the repository's. */
async function candidateGit(
  root: string,
  index: string,
  args: string[],
  stdin?: Uint8Array,
): Promise<void> {
  const outcome = await runFiniteCommand({
    argv: ['git', ...args],
    cwd: root,
    environment: ambientEnvironmentWith({ GIT_INDEX_FILE: index }),
    descendants: 'terminate-after-leader',
    ...(stdin === undefined ? {} : { stdin }),
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: CANDIDATE_CHECKOUT_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `Cannot check out the candidate: git ${args[0]} exited ${outcome.exitCode ?? outcome.signal}: ${commandText(outcome, 'stderr', { trim: true })}`,
    );
}

/**
 * Digest of the files of `commit` the gate reads: the digest `gateInputDigest` computes on a
 * checkout of that commit with nothing else in it. The files are checked out into a scratch
 * directory through an index of their own, so the commit's own attributes decide line endings and
 * filters as a checkout's would, and the working tree and the repository's index are neither read
 * nor written. Equal to an attestation's `gateDigest`, it says the gate ran on exactly the bytes of
 * the commit, whatever the working tree holds now and whatever the index pretends about it
 * (`assume-unchanged`, `skip-worktree`). A submodule the gate reads is refused as the working
 * tree's digest refuses it.
 */
export async function commitGateDigest(input: {
  root: string;
  commit: string;
  excludedPaths: string[];
  excludedPatterns: string[];
}): Promise<string> {
  const excluded = gateExclusion(input);
  const { below, entries } = await commitEntries(input.root, input.commit);
  const files = entries
    .filter((entry) => !excluded(entry.file))
    .map((entry) => {
      if (entry.type !== 'blob')
        throw new Error(`Consumer source entry is not a file or symlink: ${entry.file}`);
      return entry.file;
    })
    .sort();
  return withRunScratch({ prefix: 'devkit-candidate-gate' }, async (scratch) => {
    const index = path.join(scratch.root, 'index');
    const tree = path.join(scratch.root, 'tree');
    await candidateGit(input.root, index, ['read-tree', input.commit]);
    if (files.length > 0)
      await candidateGit(
        input.root,
        index,
        ['checkout-index', '-z', '--stdin', `--prefix=${tree}/`],
        new TextEncoder().encode(files.map((file) => `${file}\0`).join('')),
      );
    return digestFiles(path.join(tree, below), files);
  });
}
