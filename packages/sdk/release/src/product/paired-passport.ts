import type { Dirent } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { isolatedGitEnvironment } from '../../../src/git-environment.ts';

const PASSPORT_FILE = '.passport.json';
const PASSPORT_LIMIT_BYTES = 1_048_576;
const GIT_TIMEOUT_MS = 8_000;

/** One Git question in a checkout, with no user or system Git configuration read. */
export async function runIsolatedGit(
  repositoryRoot: string,
  args: readonly string[],
  maxBytes: number,
) {
  return runFiniteCommand({
    argv: ['git', '-C', repositoryRoot, ...args],
    cwd: repositoryRoot,
    environment: isolatedGitEnvironment(),
    descendants: 'terminate-after-leader',
    timeoutMs: GIT_TIMEOUT_MS,
    output: { capture: { maxBytes } },
  });
}

/** The top of the working tree `directory` is in, or `null` outside one (or without Git). */
export async function gitTopLevel(directory: string): Promise<string | null> {
  // tolerates: a host without Git, or a directory Git cannot enter, is outside any working tree.
  const result = await runIsolatedGit(
    directory,
    ['rev-parse', '--show-toplevel'],
    4_096,
  ).catch(() => null);
  if (result === null || result.exitCode !== 0) return null;
  const top = commandText(result, 'stdout', { trim: true });
  return top.length === 0 ? null : top;
}

/**
 * The one `origin` URL of the checkout rooted at `repositoryRoot`, or `null`: none, several, or a
 * root that is not the top of its working tree (a directory inside another checkout names that
 * checkout's origin, not its own).
 */
export async function singleOriginUrl(repositoryRoot: string): Promise<string | null> {
  const [topLevel, isBare] = await Promise.all([
    runIsolatedGit(repositoryRoot, ['rev-parse', '--show-toplevel'], 4_096),
    runIsolatedGit(repositoryRoot, ['rev-parse', '--is-bare-repository'], 1_024),
  ]);
  const bare =
    isBare.exitCode === 0 && commandText(isBare, 'stdout', { trim: true }) === 'true';
  if (!bare) {
    if (topLevel.exitCode !== 0) return null;
    const rawTop = commandText(topLevel, 'stdout', { trim: true });
    if (rawTop.length === 0) return null;
    try {
      if ((await realpath(rawTop)) !== (await realpath(repositoryRoot))) return null;
    } catch {
      // tolerates: cannot confirm git toplevel matches repositoryRoot, so it names no origin.
      return null;
    }
  }
  const result = await runIsolatedGit(
    repositoryRoot,
    ['config', '--get-all', 'remote.origin.url'],
    16_384,
  );
  if (result.exitCode !== 0) return null;
  const urls = commandText(result, 'stdout', { trim: true })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return urls.length === 1 ? (urls[0] ?? null) : null;
}

/** The checkout a local `origin` names (`/path` or `file:///path`), or `null` for a remote one. */
export function localOriginPath(url: string): string | null {
  if (path.isAbsolute(url)) return url;
  if (!url.startsWith('file://')) return null;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    // tolerates: a file URL that does not parse names no checkout.
    return null;
  }
}

interface SiblingPassport {
  readonly passportFile: string;
  readonly written: unknown;
}

function declaredSourceRepositoryId(written: unknown): string | null {
  if (typeof written !== 'object' || written === null) return null;
  const source = Reflect.get(written, 'source');
  if (typeof source !== 'object' || source === null) return null;
  const repositoryId = Reflect.get(source, 'repositoryId');
  return typeof repositoryId === 'string' && repositoryId.length > 0
    ? repositoryId
    : null;
}

/**
 * The passports beside `repositoryRoot` that declare it as their source (`source.repositoryId`):
 * a public checkout keeps no passport of its own, and its private working half, checked out next
 * to it, names it. Each caller judges what it found; this only finds it, one per real directory.
 */
export async function siblingPassportsDeclaringSource(
  repositoryRoot: string,
  targetRepositoryId: string,
): Promise<SiblingPassport[]> {
  let selfRealPath = repositoryRoot;
  try {
    selfRealPath = await realpath(repositoryRoot);
  } catch {
    // tolerates: fallback to resolved path when realpath is unavailable on the checkout.
    selfRealPath = repositoryRoot;
  }
  const parent = path.dirname(selfRealPath);
  if (parent === selfRealPath) return [];
  let entries: Dirent[];
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    // tolerates: an inaccessible or missing parent directory has no sibling to read.
    return [];
  }
  const found = new Map<string, SiblingPassport>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidateRoot = path.resolve(parent, entry.name);
    if (candidateRoot === repositoryRoot) continue;
    let candidateRealPath = candidateRoot;
    try {
      candidateRealPath = await realpath(candidateRoot);
    } catch {
      // tolerates: unreadable or transient sibling directory is ignored during companion lookup.
      continue;
    }
    if (candidateRealPath === selfRealPath) continue;
    const passportFile = path.join(candidateRoot, PASSPORT_FILE);
    let written: unknown;
    try {
      const bytes = await readBoundedRegularBytes(passportFile, PASSPORT_LIMIT_BYTES);
      written = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      // tolerates: unrelated sibling directories without a readable passport are ignored.
      continue;
    }
    if (declaredSourceRepositoryId(written) !== targetRepositoryId) continue;
    found.set(candidateRealPath, { passportFile, written });
  }
  return [...found.values()].sort((left, right) =>
    left.passportFile.localeCompare(right.passportFile),
  );
}
