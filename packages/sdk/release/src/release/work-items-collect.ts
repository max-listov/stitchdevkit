import path from 'node:path';
import {
  type ReleaseIntentDeclaration,
  type ReleaseWorkItemReference,
  sealReleaseIntentDeclaration,
} from './intent-evidence.ts';
import { commitEpochMs, runGitText } from './work-items-git.ts';
import {
  type ClosedWorkItem,
  collectFromCompanionRoot,
  collectFromSameRepository,
  discoverCompanionRoots,
  normalizeProjectId,
  readCommittedPassport,
} from './work-items-sources.ts';

const MAX_COLLECTED_WORK_ITEMS = 64;
const MINUTE_MS = 60_000;

export interface CollectedWorkItemsResult {
  status: 'collected' | 'unavailable';
  items: ReleaseWorkItemReference[];
  /** The closed tasks the release has no room for, by their files. */
  omitted: string[];
  reason?: 'no-previous-sha' | 'no-backlog-source';
}

const addressOf = (item: ReleaseWorkItemReference): string =>
  `${item.repositoryId}:${item.locator ?? item.workItemId}`;

/** Those another project asked for stay first, then those closed last; the rest is named. */
function fitIntoRelease(closed: readonly ClosedWorkItem[]): {
  kept: ReleaseWorkItemReference[];
  omitted: string[];
} {
  const ranked = [...closed].sort(
    (left, right) =>
      Number(right.awaited) - Number(left.awaited) ||
      right.completedMs - left.completedMs ||
      addressOf(left.reference).localeCompare(addressOf(right.reference)),
  );
  return {
    kept: ranked
      .slice(0, MAX_COLLECTED_WORK_ITEMS)
      .map(({ reference }) => reference)
      .sort((left, right) => addressOf(left).localeCompare(addressOf(right))),
    omitted: ranked
      .slice(MAX_COLLECTED_WORK_ITEMS)
      .map(({ reference }) => addressOf(reference)),
  };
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
    return { status: 'unavailable', items: [], omitted: [], reason: 'no-previous-sha' };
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
    return { status: 'unavailable', items: [], omitted: [], reason: 'no-backlog-source' };
  }
  const docRoot = passport?.docs?.root ?? 'docs';
  const repositoryId = sourceRepoId ?? path.basename(input.repositoryRoot);

  let foundAnyBacklog = false;
  const deduped = new Map<string, ClosedWorkItem>();
  const addItems = (items: readonly ClosedWorkItem[]) => {
    for (const item of items) {
      const key = `${item.reference.repositoryId}:${item.reference.workItemId}`;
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
    return { status: 'unavailable', items: [], omitted: [], reason: 'no-backlog-source' };
  }
  const { kept, omitted } = fitIntoRelease([...deduped.values()]);
  return { status: 'collected', items: kept, omitted };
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
  /** Told once when closed tasks did not fit; without it the line goes to stderr. */
  report?: (line: string) => void;
}): Promise<ReleaseIntentDeclaration | undefined> {
  const now = input.now ?? new Date();
  const collected = await collectClosedWorkItems({ ...input, now });
  if (collected.status !== 'collected') return undefined;
  if (collected.omitted.length > 0)
    (input.report ?? console.error)(
      `the release names ${collected.items.length} of ${collected.items.length + collected.omitted.length} closed tasks; not in it: ${collected.omitted.join(', ')}`,
    );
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
