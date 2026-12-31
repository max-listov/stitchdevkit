import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from '../../../src/bounded-file.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../engine/command.ts';
import {
  type ObservationJournalRecord,
  ObservationJournalRecordSchema,
} from '../node/observation/observation-event-input.ts';
import {
  type ObservationJournalLayout,
  observationJournalTail,
  readObservationRecordJson,
  roots,
  sequenceOf,
} from '../node/observation/observation-journal-layout.ts';
import { createCommitWriter, type ReleaseKey } from './commits.ts';
import type { NodeRelease } from './contract.ts';
import {
  foldReleaseEvent,
  isReleaseEvent,
  type RecordedAttempt,
  RecordedAttemptSchema,
} from './fold.ts';
import { normalizeRepositorySlug } from './release-links.ts';
import {
  changeReleaseHistory,
  type ReleaseHistoryWriter,
  readFollowedJournals,
  releaseTarget,
} from './store.ts';

/** A deployment whose own journal tells of its releases. */
export interface FollowedDeployment {
  readonly identity: ReleaseObservationIdentity;
  readonly runtimeRoot: string;
}

interface Journal {
  /** A deployment that moves to another folder takes its journal along, so it is known by its identity. */
  readonly name: string;
  readonly root: string;
}

/** Records taken in by one transaction, so a history that begins on a long journal is never one long write. */
const RECORDS_AT_ONCE = 500;
const FILES_READ_AT_ONCE = 12;

const deploymentJournal = ({ identity, runtimeRoot }: FollowedDeployment): Journal => ({
  name: `deployment:${identity.projectId}/${identity.deploymentId}/${identity.environment}`,
  root: runtimeRoot,
});

const PASSPORT_LIMIT_BYTES = 1_048_576;
const SourcePassportSchema = z.object({
  identity: PassportRepositoryIdentitySchema,
  source: z.unknown().optional(),
});

/** One event with the attempt it closes and any passport repository verified from its checkout. */
interface ReadEvent {
  readonly record: ObservationJournalRecord;
  readonly attempt: RecordedAttempt | null;
  readonly repository: string | null;
}

/**
 * Resolve a source checkout's declared `owner/repo` from `<cwd>/.passport.json` only when the
 * passport belongs to `projectId` and is not a companion working repository.
 */
async function readPassportRepositoryForProject(
  cwd: string,
  projectId: string,
  cache: Map<string, { readonly projectKey: string; readonly repository: string } | null>,
): Promise<string | null> {
  const resolved = path.resolve(cwd);
  let entry = cache.get(resolved);
  if (entry === undefined) {
    entry = null;
    const text = await readBoundedRegularFileOrNull(
      path.join(resolved, '.passport.json'),
      PASSPORT_LIMIT_BYTES,
      // tolerates: missing or unreadable checkout passport never stops history following.
    ).catch(() => null);
    const parsed = SourcePassportSchema.safeParse(
      text === null ? null : parseJsonOrNull(text),
    );
    if (parsed.success && parsed.data.source === undefined) {
      const { project, repositoryId } = parsed.data.identity;
      const repository = normalizeRepositorySlug(repositoryId);
      const projectKey = project ?? repositoryId.split('/').at(-1) ?? '';
      if (repository !== null && projectKey.length > 0) {
        entry = { projectKey, repository };
      }
    }
    cache.set(resolved, entry);
  }
  return entry !== null && entry.projectKey === projectId ? entry.repository : null;
}

function recordNeedsPassportRepository(record: ObservationJournalRecord): string | null {
  const cwd = record.payload.cwd;
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return null;
  if (
    normalizeRepositorySlug(
      typeof record.payload.repository === 'string' ? record.payload.repository : null,
    ) !== null
  )
    return null;
  const content = record.payload.releaseContent;
  if (
    content !== null &&
    typeof content === 'object' &&
    'repositoryId' in content &&
    typeof content.repositoryId === 'string' &&
    normalizeRepositorySlug(content.repositoryId) !== null
  )
    return null;
  return cwd;
}

/** The attempt a failed deployment left, which says why; one that is gone leaves the reason unsaid. */
async function attemptOf(
  root: string,
  record: ObservationJournalRecord,
): Promise<RecordedAttempt | null> {
  if (record.attemptId === null || record.payload.state !== 'failed') return null;
  const text = await readBoundedRegularFileOrNull(
    path.join(root, 'state/runtime/attempts', `${record.sha}-${record.attemptId}.json`),
    STAGE_OUTPUT_MAX_BYTES,
    // tolerates: an attempt that cannot be read; the release is remembered without its reason.
  ).catch(() => null);
  const parsed = RecordedAttemptSchema.safeParse(
    text === null ? null : parseJsonOrNull(text),
  );
  return parsed.success ? parsed.data : null;
}

async function readEvent(
  root: string,
  layout: ObservationJournalLayout,
  name: string,
  passportCache: Map<
    string,
    { readonly projectKey: string; readonly repository: string } | null
  >,
): Promise<ReadEvent | null> {
  // tolerates: a record that cannot be read is counted and told; it must not stop the ones after it.
  const read = await readObservationRecordJson(layout, name.slice(0, -5)).catch(
    () => null,
  );
  const parsed = ObservationJournalRecordSchema.safeParse(
    read?.status === 'ok' ? read.value : null,
  );
  if (!parsed.success) return null;
  const cwdForPassport = recordNeedsPassportRepository(parsed.data);
  const [attempt, repository] = await Promise.all([
    attemptOf(root, parsed.data),
    cwdForPassport === null
      ? Promise.resolve(null)
      : readPassportRepositoryForProject(
          cwdForPassport,
          parsed.data.observation.projectId,
          passportCache,
        ),
  ]);
  return { record: parsed.data, attempt, repository };
}

/**
 * The records after the cursor. A journal that was begun again ends before the cursor and is read from its
 * start; one pruned past the cursor is read from what is left, and records of it are lost to the history.
 */
async function tailAfter(
  layout: ObservationJournalLayout,
  cursor: string | null,
): Promise<{ names: readonly string[]; lost: boolean }> {
  const tail = await observationJournalTail(layout, cursor);
  const read = cursor === null ? 0 : sequenceOf(cursor);
  const head = 'headCursor' in tail && tail.headCursor ? sequenceOf(tail.headCursor) : 0;
  if (tail.status === 'ok' && head >= read) return { names: tail.names, lost: false };
  const whole = await observationJournalTail(layout, null);
  if (whole.status !== 'ok') return { names: [], lost: false };
  return { names: whole.names, lost: tail.status === 'ok' || read < whole.discarded };
}

/** Takes the events into the history and answers with the releases they are of. */
function takeIn(
  history: ReleaseHistoryWriter,
  events: readonly ReadEvent[],
): ReleaseKey[] {
  const initial = new Map<string, NodeRelease | null>();
  const touched = new Map<string, NodeRelease>();
  for (const { record, attempt, repository } of events) {
    if (!isReleaseEvent(record)) continue;
    const { invocationId, observation } = record;
    const key = `${invocationId} ${releaseTarget(observation)}`;
    let known = touched.get(key);
    if (known === undefined) {
      const stored = history.find(invocationId, observation);
      initial.set(key, stored);
      /* A copy of a release this machine turned out to make itself: the journal tells it from the start. */
      known = stored === null || stored.copy ? undefined : stored;
    }
    touched.set(key, {
      /* What was handed over becomes this machine's own once its journal tells of the same release. */
      ...foldReleaseEvent(known ?? null, record, attempt, { repository }),
      node: null,
      transferred: null,
    });
  }
  for (const [key, release] of touched) {
    const before = initial.get(key) ?? null;
    if (before !== null && canonicalDigest(before) === canonicalDigest(release)) continue;
    history.keep(release);
  }
  return [...touched.values()];
}

export interface ReleaseHistoryFollower {
  /** Take in what the journals say since the last time; answers with the records it read. */
  follow(): Promise<number>;
}

/**
 * Keeps the history of the machine up with the journals its releases write: the one of each deployment
 * and the one of its publications. It reads them itself, by its own cursor, so what the node prunes of its
 * index is not lost to the history, and a history that begins today has everything they still hold.
 */
export function createReleaseHistoryFollower(input: {
  root: string;
  /** Where the machine journals its publications; without it only the deployments are followed. */
  publicationRoot?: string;
  deployments: () => Promise<readonly FollowedDeployment[]>;
  report?: (line: string) => void;
  now?: () => Date;
}): ReleaseHistoryFollower {
  const { root } = input;
  const now = input.now ?? (() => new Date());
  const report = input.report ?? ((line) => console.error(line));
  let followed: Map<string, string> | null = null;
  const writeCommits = createCommitWriter(root);

  /** Takes in the next records of a journal, and says whether it has to be asked again. */
  async function takeNext(
    journal: Journal,
    cursors: Map<string, string>,
    passportCache: Map<
      string,
      { readonly projectKey: string; readonly repository: string } | null
    >,
  ): Promise<{ records: number; more: boolean; releases?: ReleaseKey[] }> {
    const cursor = cursors.get(journal.name) ?? null;
    const layout = roots(journal.root);
    const { names, lost } = await tailAfter(layout, cursor);
    const batch = names.slice(0, RECORDS_AT_ONCE);
    const last = batch.at(-1)?.slice(0, -5);
    if (last === undefined) return { records: 0, more: false };
    const events = await mapConcurrently(batch, {
      limit: FILES_READ_AT_ONCE,
      run: (name) => readEvent(journal.root, layout, name, passportCache),
    });
    const readable = events.filter((event) => event !== null);
    const taken = await changeReleaseHistory(
      root,
      (history) => {
        if (history.cursorOf(journal.name) !== cursor) return null;
        if (lost) history.missed(now());
        const releases = takeIn(history, readable);
        history.follow(journal.name, last);
        return releases;
      },
      { now: now() },
    );
    if (taken === null) {
      /* Another process took them in, or the history was begun again: go on from where it stands now. */
      const stands = await readFollowedJournals(root);
      cursors.clear();
      for (const [name, at] of stands) cursors.set(name, at);
      return { records: 0, more: true };
    }
    cursors.set(journal.name, last);
    if (lost)
      report(
        `release-history-gap: records of ${layout.entries} were removed before they were read`,
      );
    if (readable.length < batch.length)
      report(
        `release-history-record-unreadable: ${batch.length - readable.length} record(s) of ${layout.entries} up to ${last}`,
      );
    return {
      records: batch.length,
      more: names.length > batch.length,
      releases: taken,
    };
  }

  return {
    async follow() {
      if (followed === null) {
        /* The history begins with the first look, also on a machine that has released nothing yet. */
        await changeReleaseHistory(root, () => undefined, { now: now() });
        followed = await readFollowedJournals(root);
      }
      const cursors = followed;
      const deployments = await input.deployments();
      const journals: Journal[] = [
        ...(input.publicationRoot === undefined
          ? []
          : [{ name: 'publications', root: input.publicationRoot }]),
        ...deployments.map(deploymentJournal),
      ];
      const passportCache = new Map<
        string,
        { readonly projectKey: string; readonly repository: string } | null
      >();
      let read = 0;
      const releases: ReleaseKey[] = [];
      for (const journal of journals) {
        let more = true;
        while (more) {
          const taken = await takeNext(journal, cursors, passportCache);
          read += taken.records;
          releases.push(...(taken.releases ?? []));
          more = taken.more;
        }
      }
      await writeCommits(releases, deployments);
      return read;
    },
  };
}

/** Takes in the last words of one deployment, for whoever is about to remove its journal. */
export async function followDeploymentReleases(
  root: string,
  deployment: FollowedDeployment,
): Promise<void> {
  await createReleaseHistoryFollower({
    root,
    deployments: () => Promise.resolve([deployment]),
  }).follow();
}

/**
 * Follow, and say a failure instead of throwing it: the events of the node are read by the same pass, and
 * they must not stop because the history cannot be written. One failure is said once until it changes.
 */
export function followingAloud(
  follower: ReleaseHistoryFollower,
  report: (line: string) => void = (line) => console.error(line),
): () => Promise<void> {
  const said = new Set<string>();
  return async () => {
    try {
      await follower.follow();
      said.clear();
    } catch (error) {
      const line = `release-history-not-followed: ${error instanceof Error ? error.message : String(error)}`;
      if (said.has(line)) return;
      said.clear();
      said.add(line);
      report(line);
    }
  };
}
