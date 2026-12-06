import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { stampInstant } from '../../../quality/src/document-time.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { frontmatterHeader } from '../../../src/frontmatter.ts';
import {
  readDirentsOrEmpty,
  readDirentsOrNull,
  readTextOrNull,
} from '../../../src/fs-presence.ts';
import { commandText, runFiniteCommand } from '../../../src/index.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import {
  type ReleaseIntentDeclaration,
  type ReleaseWorkItemReference,
  ReleaseWorkItemReferenceSchema,
  sealReleaseIntentDeclaration,
} from './intent-evidence.ts';

const MAX_COLLECTED_WORK_ITEMS = 64;
const GIT_QUERY_TIMEOUT_MS = 10_000;
const GIT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MINUTE_MS = 60_000;

const PassportSummarySchema = z
  .object({
    identity: z
      .object({
        repositoryId: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
      })
      .loose()
      .optional(),
    source: z
      .object({
        repositoryId: z.string().min(1).optional(),
      })
      .loose()
      .optional(),
    docs: z
      .object({
        root: z.string().min(1).optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

type PassportSummary = z.infer<typeof PassportSummarySchema>;

const WorkItemFrontmatterSchema = z
  .object({
    status: z.string().optional(),
    completed: z.union([z.string(), z.date()]).optional(),
    workItemId: z.string().min(1).optional(),
  })
  .loose();

export interface CollectedWorkItemsResult {
  status: 'collected' | 'unavailable';
  items: ReleaseWorkItemReference[];
  reason?: 'no-previous-sha' | 'no-backlog-source';
}

function gitBlobId(bytes: Uint8Array): string {
  return createHash('sha1')
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex');
}

async function runGitText(
  cwd: string,
  args: readonly string[],
  options?: { trim?: boolean },
): Promise<{ ok: boolean; stdout: string }> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: GIT_MAX_OUTPUT_BYTES } },
  });
  return {
    ok: result.exitCode === 0,
    stdout: commandText(result, 'stdout', { trim: options?.trim ?? true }),
  };
}

async function runGitBytes(
  cwd: string,
  args: readonly string[],
): Promise<Uint8Array | null> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    timeoutMs: GIT_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: GIT_MAX_OUTPUT_BYTES } },
  });
  return result.exitCode === 0 ? result.stdout : null;
}

function parsePassportJson(text: string | null): PassportSummary | null {
  if (text === null) return null;
  try {
    const parsed = PassportSummarySchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: malformed passport JSON leaves companion/source discovery fail-open
    return null;
  }
}

async function readCommittedPassport(
  repositoryRoot: string,
  sha: string,
): Promise<PassportSummary | null> {
  const committed = await runGitText(repositoryRoot, ['show', `${sha}:.passport.json`], {
    trim: false,
  });
  if (committed.ok) return parsePassportJson(committed.stdout);
  return parsePassportJson(
    await readTextOrNull(path.join(repositoryRoot, '.passport.json')),
  );
}

function parseCardFrontmatter(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes);
  const header = frontmatterHeader(text);
  if (header === null) return null;
  try {
    const parsed = WorkItemFrontmatterSchema.safeParse(parseYaml(header));
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: malformed YAML frontmatter in one card is skipped rather than aborting collection
    return null;
  }
}

function normalizeProjectId(candidate: string | undefined): string | null {
  if (candidate === undefined) return null;
  const parsed = ProjectIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function buildWorkItemReference(input: {
  projectId: string;
  repositoryId: string;
  locator: string;
  bytes: Uint8Array;
  workItemId?: string;
  capturedAt: string;
}): ReleaseWorkItemReference | null {
  const parsed = ReleaseWorkItemReferenceSchema.safeParse({
    projectId: input.projectId,
    repositoryId: input.repositoryId,
    workItemId: input.workItemId ?? path.basename(input.locator, '.md'),
    snapshot: {
      revision: `blob:${gitBlobId(input.bytes)}`,
      sha256: sha256Hex(input.bytes),
      lifecycle: 'resolved',
      capturedAt: input.capturedAt,
    },
    locator: input.locator,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * Parse `git -c core.quotePath=false diff --name-status -M --diff-filter=AR -z` output,
 * returning the destination repository path for every added (`A`) or renamed (`R*`) file.
 */
function parseAddedOrRenamedPaths(raw: string): string[] {
  const tokens = raw.split('\0');
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; ) {
    const status = tokens[index];
    if (!status) {
      index += 1;
      continue;
    }
    if (status.startsWith('R')) {
      const destination = tokens[index + 2];
      if (destination) paths.push(destination);
      index += 3;
      continue;
    }
    if (status.startsWith('A')) {
      const added = tokens[index + 1];
      if (added) paths.push(added);
      index += 2;
      continue;
    }
    index += 2;
  }
  return paths;
}

async function commitEpochMs(
  repositoryRoot: string,
  rev: string,
): Promise<number | null> {
  const shown = await runGitText(repositoryRoot, ['show', '-s', '--format=%ct', rev]);
  if (!shown.ok || !/^\d+$/u.test(shown.stdout)) return null;
  return Number(shown.stdout) * 1_000;
}

async function discoverCompanionRoots(input: {
  repositoryRoot: string;
  sourceRepoId: string | undefined;
  projectId: string | null;
  explicit?: readonly string[];
}): Promise<string[]> {
  if (input.explicit !== undefined) return [...input.explicit];
  const resolvedSelf = path.resolve(input.repositoryRoot);
  const parent = path.dirname(resolvedSelf);
  const baseName = path.basename(resolvedSelf);
  const siblings = await readDirentsOrEmpty(parent);
  const matched: string[] = [];
  for (const dirent of siblings) {
    if (!dirent.isDirectory()) continue;
    const candidateRoot = path.join(parent, dirent.name);
    if (path.resolve(candidateRoot) === resolvedSelf) continue;
    const passport = parsePassportJson(
      await readTextOrNull(path.join(candidateRoot, '.passport.json')),
    );
    if (passport === null) continue;
    const matchesSource =
      input.sourceRepoId !== undefined &&
      passport.source?.repositoryId === input.sourceRepoId;
    const matchesDevSibling =
      dirent.name === `${baseName}-dev` &&
      input.projectId !== null &&
      passport.identity?.project === input.projectId;
    if (matchesSource || matchesDevSibling) matched.push(candidateRoot);
  }
  return matched.sort();
}

async function collectFromSameRepository(input: {
  repositoryRoot: string;
  sha: string;
  previousSha: string;
  docRoot: string;
  projectId: string;
  repositoryId: string;
  capturedAt: string;
}): Promise<{ hasBacklog: boolean; items: ReleaseWorkItemReference[] }> {
  const doneRelative = `${input.docRoot.replace(/\/+$/u, '')}/backlog/done`;
  const [hasAtTarget, hasAtPrev] = await Promise.all([
    runGitText(input.repositoryRoot, [
      'ls-tree',
      '-d',
      '--name-only',
      input.sha,
      '--',
      doneRelative,
    ]),
    runGitText(input.repositoryRoot, [
      'ls-tree',
      '-d',
      '--name-only',
      input.previousSha,
      '--',
      doneRelative,
    ]),
  ]);
  const hasBacklog =
    (hasAtTarget.ok && hasAtTarget.stdout.length > 0) ||
    (hasAtPrev.ok && hasAtPrev.stdout.length > 0);
  if (!hasBacklog) return { hasBacklog: false, items: [] };

  const diff = await runGitText(
    input.repositoryRoot,
    [
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-status',
      '-M',
      '--diff-filter=AR',
      '-z',
      input.previousSha,
      input.sha,
      '--',
      doneRelative,
    ],
    { trim: false },
  );
  if (!diff.ok) return { hasBacklog: true, items: [] };

  const items: ReleaseWorkItemReference[] = [];
  for (const locator of parseAddedOrRenamedPaths(diff.stdout).sort()) {
    if (
      !locator.endsWith('.md') ||
      path.basename(locator).toLowerCase() === 'readme.md'
    ) {
      continue;
    }
    const bytes = await runGitBytes(input.repositoryRoot, [
      'cat-file',
      'blob',
      `${input.sha}:${locator}`,
    ]);
    if (bytes === null) continue;
    const frontmatter = parseCardFrontmatter(bytes);
    if (frontmatter === null) continue;
    const reference = buildWorkItemReference({
      projectId: input.projectId,
      repositoryId: input.repositoryId,
      locator,
      bytes,
      ...(frontmatter.workItemId ? { workItemId: frontmatter.workItemId } : {}),
      capturedAt: input.capturedAt,
    });
    if (reference !== null) items.push(reference);
  }
  return { hasBacklog: true, items };
}

async function collectFromCompanionRoot(input: {
  companionRoot: string;
  fallbackProjectId: string;
  windowStartMs: number;
  windowEndMs: number;
  capturedAt: string;
}): Promise<{ hasBacklog: boolean; items: ReleaseWorkItemReference[] }> {
  const passport = parsePassportJson(
    await readTextOrNull(path.join(input.companionRoot, '.passport.json')),
  );
  const docRoot = (passport?.docs?.root ?? 'docs').replace(/\/+$/u, '');
  const doneRelative = `${docRoot}/backlog/done`;
  const entries = await readDirentsOrNull(path.join(input.companionRoot, doneRelative));
  if (entries === null) return { hasBacklog: false, items: [] };

  const projectId =
    normalizeProjectId(passport?.identity?.project) ?? input.fallbackProjectId;
  const repositoryId =
    passport?.identity?.repositoryId ?? path.basename(input.companionRoot);
  const items: ReleaseWorkItemReference[] = [];
  const files = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.md') &&
        entry.name.toLowerCase() !== 'readme.md',
    )
    .map((entry) => entry.name)
    .sort();
  for (const name of files) {
    const locator = `${doneRelative}/${name}`;
    let bytes: Uint8Array;
    try {
      bytes = await readFile(path.join(input.companionRoot, locator));
    } catch {
      // tolerates: unreadable individual card is skipped rather than aborting release collection
      continue;
    }
    const frontmatter = parseCardFrontmatter(bytes);
    if (frontmatter === null) continue;
    const completedRaw = frontmatter.completed;
    if (typeof completedRaw !== 'string') continue;
    const completedMs = stampInstant(completedRaw);
    if (
      completedMs === null ||
      completedMs < input.windowStartMs ||
      completedMs > input.windowEndMs
    ) {
      continue;
    }
    const reference = buildWorkItemReference({
      projectId,
      repositoryId,
      locator,
      bytes,
      ...(frontmatter.workItemId ? { workItemId: frontmatter.workItemId } : {}),
      capturedAt: input.capturedAt,
    });
    if (reference !== null) items.push(reference);
  }
  return { hasBacklog: true, items };
}

/**
 * Collect backlog tasks closed between `previousSha` and `sha`, inspecting both the source
 * repository's own `<docRoot>/backlog/done/` diff and any sibling companion `-dev` backlog
 * checkout linked via `.passport.json`.
 */
export async function collectClosedWorkItems(input: {
  repositoryRoot: string;
  sha: string;
  previousSha: string | null;
  projectId?: string;
  companionRoots?: readonly string[];
  now?: Date;
}): Promise<CollectedWorkItemsResult> {
  if (input.previousSha === null) {
    return { status: 'unavailable', items: [], reason: 'no-previous-sha' };
  }
  const now = input.now ?? new Date();
  const capturedAt = now.toISOString();
  const passport = await readCommittedPassport(input.repositoryRoot, input.sha);
  const sourceRepoId = passport?.identity?.repositoryId;
  const projectId =
    normalizeProjectId(input.projectId) ??
    normalizeProjectId(passport?.identity?.project) ??
    normalizeProjectId(sourceRepoId?.split('/').at(-1)) ??
    normalizeProjectId(path.basename(input.repositoryRoot));
  if (projectId === null) {
    return { status: 'unavailable', items: [], reason: 'no-backlog-source' };
  }
  const docRoot = passport?.docs?.root ?? 'docs';
  const repositoryId = sourceRepoId ?? path.basename(input.repositoryRoot);

  let foundAnyBacklog = false;
  const deduped = new Map<string, ReleaseWorkItemReference>();
  const addItems = (items: readonly ReleaseWorkItemReference[]) => {
    for (const item of items) {
      const key = `${item.repositoryId}:${item.workItemId}`;
      if (!deduped.has(key)) deduped.set(key, item);
    }
  };

  const sameRepo = await collectFromSameRepository({
    repositoryRoot: input.repositoryRoot,
    sha: input.sha,
    previousSha: input.previousSha,
    docRoot,
    projectId,
    repositoryId,
    capturedAt,
  });
  if (sameRepo.hasBacklog) {
    foundAnyBacklog = true;
    addItems(sameRepo.items);
  }

  const companionRoots = await discoverCompanionRoots({
    repositoryRoot: input.repositoryRoot,
    sourceRepoId,
    projectId,
    ...(input.companionRoots === undefined ? {} : { explicit: input.companionRoots }),
  });
  if (companionRoots.length > 0) {
    const [prevMs, targetMs, headResult] = await Promise.all([
      commitEpochMs(input.repositoryRoot, input.previousSha),
      commitEpochMs(input.repositoryRoot, input.sha),
      runGitText(input.repositoryRoot, ['rev-parse', 'HEAD']),
    ]);
    if (prevMs !== null && targetMs !== null) {
      /* Minute-floor lower bound because document completed timestamps carry minute resolution. */
      const windowStartMs = Math.floor(prevMs / MINUTE_MS) * MINUTE_MS;
      const isHead = headResult.ok && headResult.stdout === input.sha;
      const windowEndMs =
        (isHead ? Math.max(targetMs, now.getTime()) : targetMs) + MINUTE_MS;
      for (const companionRoot of companionRoots) {
        const companion = await collectFromCompanionRoot({
          companionRoot,
          fallbackProjectId: projectId,
          windowStartMs,
          windowEndMs,
          capturedAt,
        });
        if (companion.hasBacklog) {
          foundAnyBacklog = true;
          addItems(companion.items);
        }
      }
    }
  }

  if (!foundAnyBacklog) {
    return { status: 'unavailable', items: [], reason: 'no-backlog-source' };
  }
  const items = [...deduped.values()]
    .sort((left, right) =>
      `${left.repositoryId}:${left.locator ?? left.workItemId}`.localeCompare(
        `${right.repositoryId}:${right.locator ?? right.workItemId}`,
      ),
    )
    .slice(0, MAX_COLLECTED_WORK_ITEMS);
  return { status: 'collected', items };
}

/**
 * Build an `auto-collected` `ReleaseIntentDeclaration` when closed work items can be verified
 * from the repository or companion backlog; returns `undefined` when no backlog window exists so
 * callers stay `not-provided` instead of fabricating an empty claim.
 */
export async function collectAutoReleaseIntent(input: {
  repositoryRoot: string;
  sha: string;
  previousSha: string | null;
  projectId?: string;
  companionRoots?: readonly string[];
  now?: Date;
}): Promise<ReleaseIntentDeclaration | undefined> {
  const now = input.now ?? new Date();
  const collected = await collectClosedWorkItems({ ...input, now });
  if (collected.status !== 'collected') return undefined;
  return sealReleaseIntentDeclaration({
    schemaVersion: 2,
    purpose: { status: 'not-provided' },
    workItems:
      collected.items.length > 0
        ? { status: 'declared', items: collected.items }
        : { status: 'none' },
    provenance: {
      kind: 'auto-collected',
      declaredAt: now.toISOString(),
    },
    workItemTransitions: { status: 'unknown', reason: 'not-declared' },
  });
}
