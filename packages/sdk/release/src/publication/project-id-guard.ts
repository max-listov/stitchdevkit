import type { Dirent, Stats } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { repositoryIdFromRemote } from '../../../quality/src/passport-repository-verification.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { isolatedGitEnvironment } from '../../../src/git-environment.ts';
import { commandText, GitShaSchema, runFiniteCommand } from '../../../src/index.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import type { ReleaseContent } from '../release/content-contract.ts';

const PASSPORT_FILE = '.passport.json';
const PASSPORT_LIMIT_BYTES = 1_048_576;
const GIT_TIMEOUT_MS = 8_000;
const REGULAR_PASSPORT_LS_TREE = /^100(?:644|755) blob [0-9a-f]{40}\t\.passport\.json$/u;

const OwnPassportSchema = z.object({
  identity: PassportRepositoryIdentitySchema,
});

const CompanionPassportSchema = z.object({
  identity: PassportRepositoryIdentitySchema,
  source: z.object({
    repositoryId: PassportRepositoryIdentitySchema.shape.repositoryId,
  }),
});

interface ResolvedPublicationProject {
  readonly projectId: string;
  readonly source: string;
}

function decodeUtf8Strict(bytes: Uint8Array, source: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new Error(
      `publication-passport-invalid: ${source} is not valid UTF-8 (${cause instanceof Error ? cause.message : String(cause)})`,
      { cause },
    );
  }
}

function parseJsonStrict(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(
      `publication-passport-invalid: ${source} is not valid JSON (${cause instanceof Error ? cause.message : String(cause)})`,
      { cause },
    );
  }
}

function repositoryLeaf(repositoryId: string): string {
  return repositoryId.split('/').at(-1) ?? '';
}

function deriveStrictProjectId(
  candidate: string,
  source: string,
  fromField: 'identity.project' | 'repositoryId leaf',
): string {
  const parsed = ProjectIdSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `publication-passport-project-invalid: ${source} derived "${candidate}" from ${fromField}, which is not a valid projectId; declare a valid identity.project in .passport.json`,
    );
  }
  return parsed.data;
}

async function runIsolatedGit(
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

async function readCommittedPassportBytes(
  repositoryRoot: string,
  sha: string,
): Promise<{ inCommit: false } | { inCommit: true; bytes: Uint8Array | null }> {
  const validSha = GitShaSchema.safeParse(sha);
  if (!validSha.success) return { inCommit: false };
  const commitCheck = await runIsolatedGit(
    repositoryRoot,
    ['cat-file', '-e', `${validSha.data}^{commit}`],
    4_096,
  );
  if (commitCheck.exitCode !== 0) return { inCommit: false };

  const treeEntry = await runIsolatedGit(
    repositoryRoot,
    ['ls-tree', '--full-tree', validSha.data, '--', PASSPORT_FILE],
    8_192,
  );
  if (treeEntry.exitCode !== 0) {
    throw new Error(
      `publication-passport-invalid: could not inspect ${PASSPORT_FILE} at ${validSha.data.slice(0, 12)} (${commandText(treeEntry, 'stderr', { trim: true })})`,
    );
  }
  const line = commandText(treeEntry, 'stdout', { trim: true });
  if (line.length === 0) return { inCommit: true, bytes: null };
  if (!REGULAR_PASSPORT_LS_TREE.test(line)) {
    throw new Error(
      `publication-passport-invalid: ${PASSPORT_FILE} at ${validSha.data.slice(0, 12)} must be a regular git blob, found "${line}"`,
    );
  }
  const shown = await runIsolatedGit(
    repositoryRoot,
    ['show', `${validSha.data}:${PASSPORT_FILE}`],
    PASSPORT_LIMIT_BYTES,
  );
  if (shown.exitCode !== 0) {
    throw new Error(
      `publication-passport-invalid: could not read ${PASSPORT_FILE} at ${validSha.data.slice(0, 12)} (${commandText(shown, 'stderr', { trim: true })})`,
    );
  }
  return { inCommit: true, bytes: shown.stdout };
}

async function resolveOwnPassportProject(
  repositoryRoot: string,
  sha: string | undefined,
): Promise<ResolvedPublicationProject | null> {
  if (sha !== undefined) {
    const committed = await readCommittedPassportBytes(repositoryRoot, sha);
    if (committed.inCommit) {
      if (committed.bytes === null) return null;
      const source = `${PASSPORT_FILE} at ${sha.slice(0, 12)}`;
      const parsed = OwnPassportSchema.safeParse(
        parseJsonStrict(decodeUtf8Strict(committed.bytes, source), source),
      );
      if (!parsed.success) {
        throw new Error(
          `publication-passport-invalid: ${source} has invalid identity (${parsed.error.issues.map((issue) => issue.message).join('; ')})`,
        );
      }
      const { project, repositoryId } = parsed.data.identity;
      const projectId = deriveStrictProjectId(
        project ?? repositoryLeaf(repositoryId),
        source,
        project !== undefined ? 'identity.project' : 'repositoryId leaf',
      );
      return { projectId, source };
    }
  }

  const file = path.join(repositoryRoot, PASSPORT_FILE);
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedRegularBytes(file, PASSPORT_LIMIT_BYTES);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(
      `publication-passport-invalid: could not read ${file} (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  const parsed = OwnPassportSchema.safeParse(
    parseJsonStrict(decodeUtf8Strict(bytes, file), file),
  );
  if (!parsed.success) {
    throw new Error(
      `publication-passport-invalid: ${file} has invalid identity (${parsed.error.issues.map((issue) => issue.message).join('; ')})`,
    );
  }
  const { project, repositoryId } = parsed.data.identity;
  const projectId = deriveStrictProjectId(
    project ?? repositoryLeaf(repositoryId),
    file,
    project !== undefined ? 'identity.project' : 'repositoryId leaf',
  );
  return { projectId, source: file };
}

async function singleOriginRepositoryId(repositoryRoot: string): Promise<string | null> {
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
      // tolerates: cannot confirm git toplevel matches repositoryRoot, so skip origin fallback.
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
  if (urls.length !== 1) return null;
  return repositoryIdFromRemote(urls[0] ?? '');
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

async function resolveCompanionPassportProject(
  repositoryRoot: string,
  targetRepositoryId: string,
): Promise<ResolvedPublicationProject | null> {
  let selfRealPath = repositoryRoot;
  try {
    selfRealPath = await realpath(repositoryRoot);
  } catch {
    // tolerates: fallback to resolved path when realpath is unavailable on the checkout.
    selfRealPath = repositoryRoot;
  }
  const parent = path.dirname(selfRealPath);
  if (parent === selfRealPath) return null;
  let entries: Dirent[];
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    // tolerates: an inaccessible or missing parent directory skips sibling companion lookup.
    return null;
  }

  const matched = new Map<
    string,
    { projectId: string; companionRepositoryId: string; passportFile: string }
  >();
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

    const parsed = CompanionPassportSchema.safeParse(written);
    if (!parsed.success) {
      throw new Error(
        `publication-passport-invalid: paired passport ${passportFile} for ${targetRepositoryId} has invalid identity (${parsed.error.issues.map((issue) => issue.message).join('; ')})`,
      );
    }
    const { project, repositoryId: companionRepositoryId } = parsed.data.identity;
    const projectId = deriveStrictProjectId(
      project ?? repositoryLeaf(parsed.data.source.repositoryId),
      `paired passport ${passportFile} (source ${targetRepositoryId})`,
      project !== undefined ? 'identity.project' : 'repositoryId leaf',
    );
    matched.set(candidateRealPath, { projectId, companionRepositoryId, passportFile });
  }

  if (matched.size === 0) return null;
  const rows = [...matched.values()].sort((left, right) =>
    left.passportFile.localeCompare(right.passportFile),
  );
  const projectIds = new Set(rows.map((row) => row.projectId));
  const companionRepoIds = new Set(rows.map((row) => row.companionRepositoryId));
  if (projectIds.size > 1 || companionRepoIds.size > 1) {
    const details = rows
      .map(
        (row) => `${row.passportFile} (${row.companionRepositoryId} -> ${row.projectId})`,
      )
      .join(', ');
    throw new Error(
      `publication-project-id-companion-conflict: multiple paired passports claim source ${targetRepositoryId}: ${details}`,
    );
  }
  const [first] = rows;
  if (!first) return null;
  return {
    projectId: first.projectId,
    source: `paired passport ${first.passportFile} (source ${targetRepositoryId})`,
  };
}

/**
 * Verify that `publication.identity.projectId` matches the canonical project key declared by the
 * checkout's `.passport.json` (or, for a public source without its own passport, a sibling paired
 * checkout whose `.passport.json` declares `source.repositoryId`).
 *
 * Fails closed before stage 1 on missing/non-directory `repositoryRoot`, corrupt/symlinked own
 * passports, invalid derived project keys, conflicting paired companions, or projectId mismatches.
 */
export async function assertPublicationProjectMatchesRepository(input: {
  readonly repositoryRoot: string;
  readonly projectId: string;
  readonly sha?: string;
  readonly repositoryId?: string;
  readonly releaseContent?: ReleaseContent;
}): Promise<void> {
  const resolvedRoot = path.resolve(input.repositoryRoot);
  let rootInfo: Stats;
  try {
    rootInfo = await stat(resolvedRoot);
  } catch (error) {
    throw new Error(
      `publication-project-id-source-unavailable: repositoryRoot ${resolvedRoot} cannot be accessed (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  if (!rootInfo.isDirectory()) {
    throw new Error(
      `publication-project-id-source-unavailable: repositoryRoot ${resolvedRoot} is not a directory`,
    );
  }

  let expected = await resolveOwnPassportProject(resolvedRoot, input.sha);
  if (expected === null) {
    const targetRepositoryId =
      input.repositoryId ??
      (input.releaseContent?.status === 'declared'
        ? input.releaseContent.repositoryId
        : undefined) ??
      (await singleOriginRepositoryId(resolvedRoot)) ??
      undefined;
    if (targetRepositoryId !== undefined) {
      expected = await resolveCompanionPassportProject(resolvedRoot, targetRepositoryId);
    }
  }
  if (expected === null) return;
  if (expected.projectId !== input.projectId) {
    throw new Error(
      `publication-project-id-mismatch: ${expected.source} declares project "${expected.projectId}", but publication.identity.projectId is "${input.projectId}"`,
    );
  }
}
