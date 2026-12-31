import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { DocumentIdSchema } from '../../../quality/src/document-id-schema.ts';
import { stampInstant } from '../../../quality/src/document-time.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { frontmatterHeader } from '../../../src/frontmatter.ts';
import {
  readDirentsOrEmpty,
  readDirentsOrNull,
  readTextOrNull,
} from '../../../src/fs-presence.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import {
  type ReleaseWorkItemReference,
  ReleaseWorkItemReferenceSchema,
} from './intent-evidence.ts';
import {
  gitBlobId,
  parseAddedOrRenamedPaths,
  runGitBytes,
  runGitText,
} from './work-items-git.ts';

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
    id: DocumentIdSchema.optional().catch(undefined),
    'requested-by': z.string().optional().catch(undefined),
  })
  .loose();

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

export async function readCommittedPassport(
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

export function normalizeProjectId(candidate: string | undefined): string | null {
  if (candidate === undefined) return null;
  const parsed = ProjectIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** A closed task of a release, with what decides whether it stays when the release holds too many. */
export interface ClosedWorkItem {
  readonly reference: ReleaseWorkItemReference;
  /** Another project asked for it, and may wait for this release. */
  readonly awaited: boolean;
  readonly completedMs: number;
}

function closedWorkItem(
  reference: ReleaseWorkItemReference,
  header: z.infer<typeof WorkItemFrontmatterSchema>,
): ClosedWorkItem {
  const asked = header['requested-by']?.trim() ?? '';
  const own = [reference.projectId, `${reference.projectId}-dev`];
  const completed =
    typeof header.completed === 'string' ? stampInstant(header.completed) : null;
  return {
    reference,
    awaited: asked.includes('/') && !own.includes(asked.split('/').at(-1) ?? ''),
    completedMs: completed ?? 0,
  };
}

function buildWorkItemReference(input: {
  projectId: string;
  repositoryId: string;
  locator: string;
  bytes: Uint8Array;
  id: string | undefined;
  capturedAt: string;
}): ReleaseWorkItemReference | null {
  const parsed = ReleaseWorkItemReferenceSchema.safeParse({
    projectId: input.projectId,
    repositoryId: input.repositoryId,
    workItemId: input.id ?? path.basename(input.locator, '.md'),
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

export async function discoverCompanionRoots(input: {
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

export async function collectFromSameRepository(input: {
  repositoryRoot: string;
  sha: string;
  previousSha: string;
  docRoot: string;
  projectId: string;
  repositoryId: string;
  capturedAt: string;
}): Promise<{ hasBacklog: boolean; items: ClosedWorkItem[] }> {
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

  const items: ClosedWorkItem[] = [];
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
      id: frontmatter.id,
      capturedAt: input.capturedAt,
    });
    if (reference !== null) items.push(closedWorkItem(reference, frontmatter));
  }
  return { hasBacklog: true, items };
}

export async function collectFromCompanionRoot(input: {
  companionRoot: string;
  fallbackProjectId: string;
  windowStartMs: number;
  windowEndMs: number;
  capturedAt: string;
}): Promise<{ hasBacklog: boolean; items: ClosedWorkItem[] }> {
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
  const items: ClosedWorkItem[] = [];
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
      id: frontmatter.id,
      capturedAt: input.capturedAt,
    });
    if (reference !== null) items.push(closedWorkItem(reference, frontmatter));
  }
  return { hasBacklog: true, items };
}
