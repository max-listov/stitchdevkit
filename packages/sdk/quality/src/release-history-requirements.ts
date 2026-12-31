import type {
  NodeReleaseHistoryReadInput,
  NodeReleaseSummary,
} from '../../release/src/release-history/contract.ts';
import { parseBacklogReference } from './backlog-reference.ts';
import { momentRange } from './document-time.ts';
import type { ReleaseRequirement } from './release-requirements.ts';
import type { TaskCard } from './task-card-schema.ts';
import {
  publishedTaskIdentities,
  releaseVersionAfter,
  sameTaskIdentity,
  type TaskResultTaskIdentity,
  TaskResultTaskIdentitySchema,
} from './task-result-contract.ts';
import {
  type ReleaseRequirementResolution,
  type ReleaseRequirementsResolution,
  resolveReleaseRequirements,
} from './task-result-resolver.ts';
import type { TaskWaitWorld } from './task-waits.ts';

/** Asks a `release-history/v1`, the one of this machine or of another. */
export type ReleaseHistoryReader = (question: NodeReleaseHistoryReadInput) => Promise<{
  readonly releases: readonly Pick<
    NodeReleaseSummary,
    'identity' | 'sha' | 'startedAt' | 'version' | 'workItems'
  >[];
  readonly nextCursor: string | null;
  /** It has every release since then; `null` from a machine without a history. */
  readonly completeSince: string | null;
}>;

/** A verified publication as its history tells it. */
export interface KnownPublication {
  readonly project: string;
  readonly registry: string;
  readonly package: string;
  readonly version: string;
  readonly sourceSha: string;
  readonly startedAt: string;
  /** The tasks it says it carries, each by its number and by its file. */
  readonly workItems: readonly TaskResultTaskIdentity[];
}

const PAGE = 500;
const coordinates = (one: Pick<KnownPublication, 'project' | 'registry' | 'package'>) =>
  `${one.project} ${one.registry} ${one.package}`;

export interface KnownPublications {
  readonly publications: readonly KnownPublication[];
  readonly completeSince: string | null;
}

/** Every verified publication the history has of these projects, or of all, whichever machine made it. */
export async function readKnownPublications(
  read: ReleaseHistoryReader,
  projects: readonly string[] | null = null,
): Promise<KnownPublications> {
  const publications: KnownPublication[] = [];
  let completeSince: string | null = null;
  for (const project of projects === null ? [undefined] : new Set(projects)) {
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<ReleaseHistoryReader>> = await read({
        kind: 'publication',
        outcomes: ['verified'],
        allNodes: true,
        texts: true,
        limit: PAGE,
        ...(project === undefined ? {} : { project }),
        ...(cursor === null ? {} : { cursor }),
      });
      for (const { identity, sha, startedAt, version, workItems } of page.releases) {
        if (!('registry' in identity) || version === null) continue;
        publications.push({
          project: identity.projectId,
          registry: identity.registry,
          package: identity.packageName,
          version,
          sourceSha: sha,
          startedAt,
          workItems: (workItems ?? []).flatMap(({ file, ...item }) =>
            publishedTaskIdentities({ ...item, file: file ?? null }),
          ),
        });
      }
      cursor = page.nextCursor;
      completeSince = page.completeSince;
    } while (cursor !== null);
  }
  return { publications, completeSince };
}

/**
 * A history does not always reach back to the first release. A package it has never heard of may well be published,
 * and so may a version it lacks among those from before it was complete: that is an answer nobody has, not
 * "not published". A version newer than all of them is one that has not come out.
 */
function notKnown(
  one: ReleaseRequirementResolution,
  known: ReadonlyMap<string, readonly KnownPublication[]>,
  completeSince: string | null,
): ReleaseRequirementResolution {
  if (one.status !== 'waiting') return one;
  const { requirement } = one;
  const published = known.get(coordinates(requirement));
  if (published === undefined)
    return {
      status: 'unavailable',
      requirement,
      reason: 'history-unavailable',
      cause: `this history has no publication of ${coordinates(requirement)}`,
    };
  if ('requires' in requirement) return one;
  const isNewest = published.every(({ version }) =>
    releaseVersionAfter(requirement.version, version),
  );
  const isAfterComplete = published.some(
    ({ startedAt, version }) =>
      completeSince !== null &&
      Date.parse(startedAt) >= Date.parse(completeSince) &&
      releaseVersionAfter(requirement.version, version),
  );
  if (isNewest || isAfterComplete) return one;
  return {
    status: 'unavailable',
    requirement,
    reason: 'history-expired',
    cause: `${requirement.version} is not among the publications of this history, which is complete only since ${completeSince ?? 'nobody knows when'}`,
  };
}

/** Whether each requirement is published, as `release-history/v1` tells it. */
export async function resolveReleaseRequirementsInHistory(input: {
  requirements: readonly ReleaseRequirement[];
  read: ReleaseHistoryReader;
  signal?: AbortSignal;
}): Promise<ReleaseRequirementsResolution> {
  const requirements = [...input.requirements];
  const { completeSince, publications: known } = await readKnownPublications(
    input.read,
    requirements.map(({ project }) => project),
  );
  const byPackage = new Map<string, KnownPublication[]>();
  for (const one of known) {
    const of = byPackage.get(coordinates(one));
    if (of === undefined) byPackage.set(coordinates(one), [one]);
    else of.push(one);
  }
  const resolution = await resolveReleaseRequirements({
    requirements,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    readPage: ({ cursor, limit }) => {
      const from = Number(cursor ?? 0);
      const to = from + limit;
      return Promise.resolve({
        status: 'ok',
        schema: 'task-result-publications/v1',
        publications: known
          .slice(from, to)
          .map(({ startedAt: _startedAt, workItems, ...publication }) => ({
            ...publication,
            ...(workItems.length === 0 ? {} : { workItems: [...workItems] }),
          })),
        nextCursor: to < known.length ? String(to) : null,
        complete: to >= known.length,
        historyComplete: true,
      });
    },
  });
  return {
    ...resolution,
    results: resolution.results.map((one) => notKnown(one, byPackage, completeSince)),
  };
}

/** What `taskWaits` asks its world of a requirement, answered by a resolution. */
export function publicationStateOf(
  one: ReleaseRequirementResolution,
): ReturnType<TaskWaitWorld['publicationOf']> {
  if (one.status === 'unavailable') return 'unknown';
  return one.status === 'satisfied' ? 'published' : 'not-published';
}

/** A dependency as the catalogue of tasks knows it. */
export interface TaskDependency {
  /** As the task writes it. */
  readonly ref: string;
  readonly project: string;
  readonly card: Pick<TaskCard, 'category' | 'completed' | 'stage' | 'id'>;
}

/** What closes without anything to publish. */
const UNPUBLISHED_CATEGORIES: ReadonlySet<string> = new Set(['ops', 'research']);

const completedBefore = (completed: string | null, moment: string): boolean => {
  /* A stamp is of a minute: the publication of the same minute may be the one that carries it. */
  const range = completed === null ? null : momentRange(completed);
  return range !== null && range.to <= Date.parse(moment);
};

/**
 * What a task that depends on another project waits for without having said so: a closed task of a package is of
 * use once it is published. It speaks of a project only when its publications name the tasks they carry by a file
 * or by the number of a document, and of a task only when it was closed since the first that did: an earlier one
 * may be there under a UUID its card no longer answers. A dependency with a requirement of its own is left.
 */
export function impliedReleaseRequirements(input: {
  project: string;
  declared: readonly ReleaseRequirement[];
  dependencies: readonly TaskDependency[];
  known: readonly KnownPublication[];
}): ReleaseRequirement[] {
  const mapped = new Map<string, KnownPublication>();
  for (const one of input.known) {
    if (!one.workItems.some(({ kind }) => kind === 'task-address')) continue;
    const first = mapped.get(one.project);
    if (first === undefined || Date.parse(one.startedAt) < Date.parse(first.startedAt))
      mapped.set(one.project, one);
  }
  const covered = new Set(input.declared.map(({ task }) => task));
  const implied: ReleaseRequirement[] = [];
  for (const { ref, project, card } of input.dependencies) {
    const publication = mapped.get(project);
    const reference = parseBacklogReference(ref);
    if (publication === undefined || project === input.project || covered.has(ref))
      continue;
    if (card.category !== null && UNPUBLISHED_CATEGORIES.has(card.category)) continue;
    if (!reference.ok || reference.reference.kind !== 'foreign-task') continue;
    if (card.stage === 'done' && completedBefore(card.completed, publication.startedAt))
      continue;
    covered.add(ref);
    const numbered = TaskResultTaskIdentitySchema.safeParse({
      kind: 'work-item',
      id: card.id,
    });
    /* A task renamed since it was published is there by its number, one published before it had a number by its file. */
    const byNumber =
      numbered.success &&
      input.known.some(({ workItems }) =>
        workItems.some((item) => sameTaskIdentity(item, numbered.data)),
      );
    implied.push({
      task: ref,
      project,
      registry: publication.registry,
      package: publication.package,
      requires: 'work-item',
      workItem: byNumber ? numbered.data : { kind: 'task-address', address: ref },
    });
  }
  return implied;
}
