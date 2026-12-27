import type { Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { repositoryIdFromRemote } from '../../../quality/src/passport-repository-verification.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { commandText } from '../../../src/command.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import {
  runIsolatedGit,
  siblingPassportsDeclaringSource,
  singleOriginUrl,
} from '../product/paired-passport.ts';
import type { ReleaseContent } from '../release/content-contract.ts';

const PASSPORT_FILE = '.passport.json';
const PASSPORT_LIMIT_BYTES = 1_048_576;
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
  const url = await singleOriginUrl(repositoryRoot);
  return url === null ? null : repositoryIdFromRemote(url);
}

async function resolveCompanionPassportProject(
  repositoryRoot: string,
  targetRepositoryId: string,
): Promise<ResolvedPublicationProject | null> {
  const matched: {
    projectId: string;
    companionRepositoryId: string;
    passportFile: string;
  }[] = [];
  for (const { passportFile, written } of await siblingPassportsDeclaringSource(
    repositoryRoot,
    targetRepositoryId,
  )) {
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
    matched.push({ projectId, companionRepositoryId, passportFile });
  }

  if (matched.length === 0) return null;
  const projectIds = new Set(matched.map((row) => row.projectId));
  const companionRepoIds = new Set(matched.map((row) => row.companionRepositoryId));
  if (projectIds.size > 1 || companionRepoIds.size > 1) {
    const details = matched
      .map(
        (row) => `${row.passportFile} (${row.companionRepositoryId} -> ${row.projectId})`,
      )
      .join(', ');
    throw new Error(
      `publication-project-id-companion-conflict: multiple paired passports claim source ${targetRepositoryId}: ${details}`,
    );
  }
  const [first] = matched;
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
