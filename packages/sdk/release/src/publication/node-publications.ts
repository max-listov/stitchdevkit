import { probeProcessOwner } from 'stitchkit/process';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  type ObservationJournalLayout,
  observationJournalTail,
  roots,
} from '../node/observation/observation-journal-layout.ts';
import {
  NODE_PUBLICATION_RETENTION_MS,
  type NodePublication,
  type NodePublicationPublisher,
  type NodePublicationSnapshot,
  NodePublicationSnapshotSchema,
  type NodePublicationStage,
} from './node-publications-contract.ts';
import {
  type PublicationTransitionRead,
  readRecentPublicationTransitions,
} from './transition-read.ts';

/** How far back a run that is still going may have begun. */
const RUN_HORIZON_MS = 24 * 60 * 60_000;
/** A run whose publisher nobody can check is believed for this long after its last transition. */
const UNCHECKED_SILENCE_MS = 2 * 60 * 60_000;
/** The most records one reading opens, the search for an earlier verified run included. */
const MAX_RECORDS = 2_000;
const PAGE_RECORDS = 128;

class InvalidRecordError extends Error {}

/** One run as its transitions tell it, oldest first. */
interface RecordedRun {
  readonly first: PublicationTransitionRead;
  readonly last: PublicationTransitionRead;
  readonly transitions: readonly PublicationTransitionRead[];
}

function targetKey({ identity }: PublicationTransitionRead): string {
  return JSON.stringify([identity.projectId, identity.registry, identity.packageName]);
}

function releaseKey({ identity, payload, sha }: PublicationTransitionRead): string {
  return JSON.stringify([identity.projectId, identity.packageName, payload.version, sha]);
}

/** Written by an observer of the registry rather than by whoever publishes. */
function isMirror(run: RecordedRun): boolean {
  return (run.last.payload.evidence?.coordination ?? null) !== null;
}

/** Runs of the given transitions, in the order they began. */
function recordedRuns(
  transitions: readonly PublicationTransitionRead[],
): readonly RecordedRun[] {
  const grouped = new Map<string, PublicationTransitionRead[]>();
  for (const transition of transitions) {
    const key = `${transition.invocationId}\0${targetKey(transition)}`;
    const group = grouped.get(key);
    if (group) group.push(transition);
    else grouped.set(key, [transition]);
  }
  return [...grouped.values()].flatMap((group) => {
    const first = group[0];
    const last = group.at(-1);
    return first && last ? [{ first, last, transitions: group }] : [];
  });
}

/** The journal read from its newest record backwards, a page at a time, within `MAX_RECORDS`. */
class JournalTail {
  private read: PublicationTransitionRead[] = [];
  private end: number;
  private opened = 0;

  constructor(
    private readonly layout: ObservationJournalLayout,
    private readonly names: readonly string[],
  ) {
    this.end = names.length;
  }

  get exhausted(): boolean {
    return this.end === 0 || this.opened >= MAX_RECORDS;
  }

  /** Every transition read so far, oldest first. */
  get transitions(): readonly PublicationTransitionRead[] {
    return this.read;
  }

  async readPage(): Promise<void> {
    const start = Math.max(0, this.end - PAGE_RECORDS);
    const outcomes = await readRecentPublicationTransitions(
      this.layout,
      this.names.slice(start, this.end),
    );
    this.opened += this.end - start;
    this.end = start;
    const page = outcomes.flatMap((outcome) => {
      if (outcome.status === 'invalid')
        throw new InvalidRecordError(`${outcome.cursor}: ${outcome.detail}`);
      return outcome.status === 'transition' ? [outcome.transition] : [];
    });
    this.read = [...page, ...this.read];
  }

  async readBackTo(instantMs: number): Promise<void> {
    while (!this.exhausted) {
      const oldest = this.read[0];
      if (oldest && Date.parse(oldest.occurredAt) < instantMs) return;
      await this.readPage();
    }
  }
}

function isStageEnd({ payload }: PublicationTransitionRead): boolean {
  return payload.state === 'running' && payload.durationMs !== null;
}

function isOver({ last }: RecordedRun): boolean {
  const { state, stage, plannedStages } = last.payload;
  return state === 'verified' ? stage === plannedStages.at(-1) : state !== 'running';
}

function stageStart(run: RecordedRun): string | null {
  const { stage } = run.last.payload;
  const began = run.transitions.find((entry) => entry.payload.stage === stage);
  return began ? transitionStart(began) : null;
}

/** When the stage of a transition began: its own time, less what it says the stage took. */
function transitionStart({ occurredAt, payload }: PublicationTransitionRead): string {
  return new Date(Date.parse(occurredAt) - (payload.durationMs ?? 0)).toISOString();
}

function completedStages({ last }: RecordedRun): number {
  const { state, stage, plannedStages } = last.payload;
  const index = plannedStages.indexOf(stage);
  return state === 'verified' || isStageEnd(last) ? index + 1 : Math.max(0, index);
}

/**
 * Every planned stage as the transitions tell it. A stage without an end of its own ended when the
 * next recorded one began: that is how a publisher that writes no end shows it.
 */
function plannedStages(run: RecordedRun): NodePublicationStage[] {
  const { last, transitions } = run;
  const lastStage = last.payload.plannedStages.indexOf(last.payload.stage);
  return last.payload.plannedStages.map((name, index) => {
    const own = transitions.filter((entry) => entry.payload.stage === name);
    const stage = { name, number: index + 1, finishedAt: null, durationMs: null };
    const [first] = own;
    const latest = own.at(-1);
    if (!first || !latest) {
      const status = index < lastStage ? 'unrecorded' : 'pending';
      return { ...stage, status, startedAt: null };
    }
    const startedAt = transitionStart(first);
    const { state, durationMs } = latest.payload;
    const next = transitions[transitions.lastIndexOf(latest) + 1];
    const ended = state !== 'running' || durationMs !== null ? latest.occurredAt : null;
    const finishedAt = ended ?? (next ? transitionStart(next) : null);
    if (finishedAt === null) return { ...stage, status: 'running', startedAt };
    return {
      ...stage,
      status: state === 'failed' ? 'failed' : 'passed',
      startedAt,
      finishedAt,
      durationMs:
        durationMs ?? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    };
  });
}

/** What each stage of a verified run took. */
function stageDurations(run: RecordedRun): ReadonlyMap<string, number> {
  return new Map(
    run.transitions.flatMap(({ payload }) =>
      payload.durationMs === null ? [] : [[payload.stage, payload.durationMs]],
    ),
  );
}

function expectedFinish(
  run: RecordedRun,
  durations: ReadonlyMap<string, number>,
  nowMs: number,
): string | null {
  const { stage, plannedStages } = run.last.payload;
  let remainingMs = 0;
  for (const planned of plannedStages.slice(completedStages(run))) {
    const usual = durations.get(planned);
    if (usual === undefined) return null;
    const began = planned === stage ? stageStart(run) : null;
    remainingMs += began ? Math.max(0, usual - (nowMs - Date.parse(began))) : usual;
  }
  return new Date(nowMs + remainingMs).toISOString();
}

/** The stage durations of the last verified run of the same package that has every stage still ahead. */
function lastDurations(
  run: RecordedRun,
  runs: readonly RecordedRun[],
): ReadonlyMap<string, number> | null {
  const ahead = run.last.payload.plannedStages.slice(completedStages(run));
  for (const earlier of runs.toReversed()) {
    if (targetKey(earlier.last) !== targetKey(run.last)) continue;
    if (earlier.last.payload.state !== 'verified' || !isOver(earlier)) continue;
    const durations = stageDurations(earlier);
    if (ahead.every((stage) => durations.has(stage))) return durations;
  }
  return null;
}

async function publisherOf(
  run: RecordedRun,
  probe: typeof probeProcessOwner,
): Promise<NodePublicationPublisher> {
  const publisher = run.transitions.findLast((entry) => entry.payload.publisher)?.payload
    .publisher;
  if (!publisher) return 'unrecorded';
  // tolerates: a probe that cannot answer proves nothing about the process, which is what `unverifiable` says.
  const owner = await probe(publisher.pid, publisher.process).catch(() => null);
  if (owner?.liveness === 'gone') return 'gone';
  return owner?.liveness === 'alive' && owner.identity === 'matched'
    ? 'alive'
    : 'unverifiable';
}

/** A run that is over, or paused, and ended before the retention window: it is not shown whoever published it. */
function isPast(run: RecordedRun, nowMs: number): boolean {
  const { state, pausedBefore } = run.last.payload;
  if (state === 'superseded') return true;
  return (
    (isOver(run) || pausedBefore !== undefined) &&
    nowMs - Date.parse(run.last.occurredAt) > NODE_PUBLICATION_RETENTION_MS
  );
}

/**
 * The state to show, or `null` for a run that is no longer of interest: one that ended before the
 * retention window, and one nobody can check that has been silent for longer than a run is.
 */
function shownState(input: {
  run: RecordedRun;
  publisher: NodePublicationPublisher;
  replaced: boolean;
  nowMs: number;
}): NodePublication['state'] | null {
  const { run, publisher, replaced, nowMs } = input;
  const { state } = run.last.payload;
  /* A superseded one is closed by the word of the run that replaced it, which is in the answer itself. */
  if (isPast(run, nowMs)) return null;
  const silentMs = nowMs - Date.parse(run.last.occurredAt);
  const recent = silentMs <= NODE_PUBLICATION_RETENTION_MS;
  if (isOver(run)) return state === 'failed' ? 'failed' : 'verified';
  if (run.last.payload.pausedBefore !== undefined) return 'paused';
  if (publisher === 'alive') return 'running';
  if (publisher === 'gone' || replaced) return recent ? 'aborted' : null;
  return silentMs <= UNCHECKED_SILENCE_MS ? 'running' : null;
}

/** The runs a machine conducts itself, each with the mirrors observers wrote of the same release. */
function withMirrors(
  runs: readonly RecordedRun[],
): readonly { run: RecordedRun; mirrors: readonly RecordedRun[] }[] {
  const conducted = runs.filter((run) => !isMirror(run));
  const mirrors = runs.filter(isMirror);
  const ownerOf = (mirror: RecordedRun) =>
    conducted.findLast((run) => releaseKey(run.last) === releaseKey(mirror.last));
  return [
    ...conducted.map((run) => ({
      run,
      mirrors: mirrors.filter((mirror) => ownerOf(mirror) === run),
    })),
    ...mirrors
      .filter((mirror) => ownerOf(mirror) === undefined)
      .map((run) => ({ run, mirrors: [] })),
  ];
}

async function readShownPublications(
  tail: JournalTail,
  probe: typeof probeProcessOwner,
  nowMs: number,
): Promise<readonly NodePublication[]> {
  await tail.readBackTo(nowMs - RUN_HORIZON_MS);
  const runs = recordedRuns(tail.transitions);
  const shown: { publication: NodePublication; run: RecordedRun }[] = [];
  for (const { run, mirrors } of withMirrors(runs)) {
    if (isPast(run, nowMs)) continue;
    const { first, last } = run;
    const publisher = await publisherOf(run, probe);
    const newest = runs.findLast((other) => targetKey(other.last) === targetKey(last));
    const state = shownState({ run, publisher, replaced: newest !== run, nowMs });
    if (state === null) continue;
    const latest = <T>(
      pick: (payload: PublicationTransitionRead['payload']) => T | undefined,
    ): T | null => {
      const found = run.transitions.findLast(
        (entry) => pick(entry.payload) !== undefined,
      );
      return (found && pick(found.payload)) ?? null;
    };
    const { projectId, registry, packageName } = last.identity;
    shown.push({
      run,
      publication: {
        invocationId: last.invocationId,
        projectId,
        cwd: latest((payload) => payload.cwd ?? undefined),
        registry,
        packageName,
        version: last.payload.version,
        tag: last.payload.tag,
        sha: last.sha,
        attemptNumber: latest((payload) => payload.attemptNumber),
        actor: latest((payload) => payload.actor),
        publisher,
        state,
        stage: last.payload.stage,
        stageStartedAt: stageStart(run),
        plannedStages: last.payload.plannedStages,
        completedStages: completedStages(run),
        stages: plannedStages(run),
        /* A run whose first record is a later stage began before the part that was read. */
        startedAt: first.payload.transitionOrdinal <= 1 ? transitionStart(first) : null,
        updatedAt: last.occurredAt,
        publishedAt: latest((payload) => payload.publishedAt),
        finishedAt: isOver(run) ? last.occurredAt : null,
        expectedFinishAt: null,
        detail: last.payload.detail ?? null,
        mirrors: mirrors.map((mirror) => ({
          invocationId: mirror.last.invocationId,
          registry: mirror.last.identity.registry,
          stage: mirror.last.payload.stage,
          state: mirror.last.payload.state,
          updatedAt: mirror.last.occurredAt,
        })),
      },
    });
  }
  /* An expected end is asked only of a run in flight, so an idle machine never searches for one. */
  const waiting = () =>
    shown.some(
      ({ publication, run }) =>
        publication.state === 'running' &&
        !lastDurations(run, recordedRuns(tail.transitions)),
    );
  while (!tail.exhausted && waiting()) await tail.readPage();
  const known = recordedRuns(tail.transitions);
  return shown
    .map(({ publication, run }) => {
      const durations =
        publication.state === 'running' ? lastDurations(run, known) : null;
      return durations
        ? { ...publication, expectedFinishAt: expectedFinish(run, durations, nowMs) }
        : publication;
    })
    .toReversed();
}

/**
 * The publications this machine conducts now, and those that ended within the last ten minutes:
 * who started each, the stage it is in, the plan and when it is expected to end.
 *
 * It opens the newest records of the publication journal alone, so its cost does not grow with the
 * journal; the whole ledger is `readPublicationRuns`. One release reported by two registries is one
 * publication with a mirror. A journal that cannot be read is `unavailable` and never an empty list.
 */
export async function readNodePublications(
  input: {
    publicationRoot?: string;
    now?: () => Date;
    probeOwner?: typeof probeProcessOwner;
  } = {},
): Promise<NodePublicationSnapshot> {
  const now = (input.now ?? (() => new Date()))();
  const observedAt = now.toISOString();
  const layout = roots(
    input.publicationRoot ?? hostAppsPlatformPaths({}).publicationRoot,
  );
  try {
    const journal = await observationJournalTail(layout, null);
    /* Only a reader that names a cursor is refused one, and this reader names none. */
    const names = journal.status === 'ok' ? journal.names : [];
    return NodePublicationSnapshotSchema.parse({
      status: 'ok',
      observedAt,
      publications: await readShownPublications(
        new JournalTail(layout, names),
        input.probeOwner ?? probeProcessOwner,
        now.getTime(),
      ),
    });
  } catch (error) {
    return NodePublicationSnapshotSchema.parse({
      status: 'unavailable',
      observedAt,
      reason:
        error instanceof InvalidRecordError ? 'record-invalid' : 'journal-unreadable',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}
