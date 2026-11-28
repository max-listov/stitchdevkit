import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../../src/index.ts';
import type { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import { pruneNodeReleaseSourceArtifacts } from '../release/source-artifacts.ts';
import {
  historicalEventLineage,
  observationLineages,
  readIdentityCutoverReceipts,
} from './cutover/observation-cutover-history.ts';
import { observationJournalRegression } from './journal-regression.ts';
import { readObservationJournal } from './observation-journal.ts';
import { observationSourceEvidence } from './observation-source-evidence.ts';
import { identityKey } from './release-identity.ts';
import { appendControl, appendEvent, recordCursor } from './release-records.ts';
import { rebindRetainedObservationSources } from './release-source-rebind.ts';
import {
  collectAbandonedTemporaries,
  readState,
  retainObservationRecords,
  writeState,
} from './release-state.ts';
import { projectObservationSourceRecord } from './source-evidence-verification.ts';

type Catalog = Awaited<ReturnType<typeof readHostAppsCatalog>>;
type State = Awaited<ReturnType<typeof readState>>['state'];
type Source = Pick<Catalog['deployments'][number], 'identity' | 'runtimeRoot'>;
type SourceCheckpoint = State['checkpoints'][string];
type JournalPage = Awaited<ReturnType<typeof readObservationJournal>>;
type OkPage = Extract<JournalPage, { records: unknown }>;

/** What each source's journal looked like when this process last walked it. */
export type WalkedJournals = Map<
  string,
  { identity: string; ownerCursor: string | null }
>;

const PAGE = 500;

/** One pass over every source, and what it counted on the way. */
interface Pass {
  readonly stateRoot: string;
  readonly state: State;
  readonly lineages: ReturnType<typeof observationLineages>;
  readonly walkedJournals: WalkedJournals;
  readonly seenIdentities: Set<string>;
  readonly seenRoots: Map<string, string>;
  readonly active: Set<string>;
  inspectedSources: number;
  appendedRecords: number;
  duplicateRecords: number;
}

/**
 * What a source's journal looks like from outside, without reading it.
 *
 * A reconcile asks every registered application for records after a cursor, and
 * every such question costs a directory listing and a retention read even when
 * the answer is "nothing new" — measured on a live node, seven of each per six
 * seconds, about 90 ms of CPU per read request with no new observations in it.
 *
 * Appending an entry changes the entries directory, and compacting changes the
 * retention file, so when neither has changed since the last pass asked, and the
 * cursor this pass would ask from is the same one, the answer cannot have changed
 * either. The nanosecond timestamp is used rather than the millisecond one
 * because two appends inside one millisecond are ordinary, and size is carried
 * beside it so that an entry added and another removed in the same tick is still
 * a change.
 */
async function journalIdentity(runtimeRoot: string): Promise<string | null> {
  const journal = path.join(runtimeRoot, 'state', 'runtime', 'observation');
  const [entries, retention] = await Promise.all([
    // tolerates: a journal that cannot be stat'ed has no identity, so the cheap skip is not taken and the full pass runs.
    stat(path.join(journal, 'entries'), { bigint: true }).catch(() => null),
    // tolerates: a retention file that cannot be stat'ed counts as none in the identity; a change is still seen through the entries.
    stat(path.join(journal, 'retention.json'), { bigint: true }).catch(() => null),
  ]);
  if (!entries) return null;
  return [
    entries.mtimeNs.toString(),
    entries.size.toString(),
    retention === null ? 'none' : retention.mtimeNs.toString(),
    retention === null ? '0' : retention.size.toString(),
  ].join(':');
}

type Control = Omit<Parameters<typeof appendControl>[1], 'identity'>;

/** A control record counts as appended only when it was new. */
function report(pass: Pass, identity: Source['identity'], control: Control): void {
  if (appendControl(pass.state, { ...control, identity })) pass.appendedRecords += 1;
}

/**
 * Two kinds of source, in one list. The catalog names desired state, and
 * a deployment reaches it only after a verified release; the accepted
 * checkpoints name what this node has taken an invocation for, which is
 * true from the first attempt. The catalog comes first, so a deployment
 * that has reached desired state is followed under its catalog root.
 */
function sourcesOf(catalog: Catalog, state: State) {
  const catalogKeys = new Set(
    catalog.deployments.map((deployment) => identityKey(deployment.identity)),
  );
  const accepted = Object.values(state.checkpoints)
    .filter(
      (checkpoint) =>
        checkpoint.accepted && !catalogKeys.has(identityKey(checkpoint.identity)),
    )
    .map((checkpoint) => ({
      identity: checkpoint.identity,
      runtimeRoot: checkpoint.runtimeRoot,
    }));
  const deployments: Source[] = [...catalog.deployments, ...accepted].sort(
    (left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
  );
  return { catalogKeys, deployments };
}

async function isRealDirectory(root: string): Promise<boolean> {
  try {
    const metadata = await lstat(root);
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch {
    // tolerates: a root that cannot be read as a directory; the caller reports the source as unavailable, which is what the pass would have said had it been read.
    return false;
  }
}

/**
 * Register one source for this pass: a second claim on an identity or on a root is a
 * conflict, and a root that is not a real directory is unavailable.
 */
async function followSource(
  pass: Pass,
  deployment: Source,
): Promise<SourceCheckpoint | null> {
  const { state } = pass;
  const key = identityKey(deployment.identity);
  const root = path.resolve(deployment.runtimeRoot);
  const previousRootIdentity = pass.seenRoots.get(root);
  const conflict: Control = {
    status: 'unavailable',
    reason: 'registration-conflict',
    firstAvailableOwnerCursor: null,
  };
  if (
    pass.seenIdentities.has(key) ||
    (previousRootIdentity && previousRootIdentity !== key)
  ) {
    report(pass, deployment.identity, conflict);
    return null;
  }
  pass.seenIdentities.add(key);
  pass.seenRoots.set(root, key);
  pass.active.add(key);
  pass.inspectedSources += 1;
  const existingCheckpoint = state.checkpoints[key];
  if (existingCheckpoint && existingCheckpoint.runtimeRoot !== root) {
    report(pass, deployment.identity, conflict);
    return null;
  }
  const checkpoint = existingCheckpoint ?? {
    identity: deployment.identity,
    runtimeRoot: root,
    ownerCursor: null,
    active: true,
    accepted: false,
  };
  checkpoint.active = true;
  state.checkpoints[key] = checkpoint;
  if (!(await isRealDirectory(checkpoint.runtimeRoot))) {
    report(pass, deployment.identity, {
      status: 'unavailable',
      reason: 'source-unavailable',
      firstAvailableOwnerCursor: null,
    });
    return null;
  }
  return checkpoint;
}

/** Append the records of one page, setting the cursor past each one it took or refused. */
async function appendPage(
  pass: Pass,
  deployment: Source,
  checkpoint: SourceCheckpoint,
  page: OkPage,
): Promise<void> {
  for (const [sourceIndex, record] of page.records.entries()) {
    const event = projectObservationSourceRecord(record);
    if (!event.success) {
      report(pass, deployment.identity, {
        status: 'corrupt-record',
        reason: 'source-event-invalid',
        firstAvailableOwnerCursor: record.cursor,
      });
      checkpoint.ownerCursor = record.cursor;
      continue;
    }
    if (
      canonicalJson(event.data.observation) !== canonicalJson(deployment.identity) &&
      !historicalEventLineage({
        lineages: pass.lineages,
        runtimeRoot: checkpoint.runtimeRoot,
        identity: event.data.observation,
        ownerCursor: record.cursor,
      })
    ) {
      report(pass, deployment.identity, {
        status: 'corrupt-record',
        reason: 'source-identity-mismatch',
        firstAvailableOwnerCursor: record.cursor,
      });
      checkpoint.ownerCursor = record.cursor;
      continue;
    }
    const original = page.sourceRecords[sourceIndex];
    if (!original) throw new Error('Observation source record is missing');
    const appended = await appendEvent(
      pass.state,
      checkpoint.runtimeRoot,
      record.cursor,
      event.data,
      observationSourceEvidence(original),
      pass.stateRoot,
    );
    if (appended === 'duplicate') pass.duplicateRecords += 1;
    else if (appended !== 'retained-refusal') pass.appendedRecords += 1;
    checkpoint.ownerCursor = record.cursor;
  }
}

/** Read one journal page by page from the checkpoint's cursor, recovering from one expired cursor. */
async function walkJournal(
  pass: Pass,
  deployment: Source,
  checkpoint: SourceCheckpoint,
): Promise<void> {
  let after = checkpoint.ownerCursor;
  let recoveredExpiry = false;
  while (true) {
    let page: JournalPage;
    try {
      page = await readObservationJournal({
        runtimeRoot: checkpoint.runtimeRoot,
        afterCursor: after,
        limit: PAGE,
      });
    } catch {
      report(pass, deployment.identity, {
        status: 'unavailable',
        reason: 'source-unavailable',
        firstAvailableOwnerCursor: null,
      });
      return;
    }
    if (page.status === 'expired-cursor') {
      report(pass, deployment.identity, {
        status: 'gap',
        reason: 'source-cursor-expired',
        firstAvailableOwnerCursor: page.firstAvailableCursor,
      });
      if (recoveredExpiry) return;
      recoveredExpiry = true;
      after = null;
      checkpoint.ownerCursor = null;
      continue;
    }
    if (page.status === 'corrupt-record') {
      report(pass, deployment.identity, {
        status: 'corrupt-record',
        reason: 'source-record-corrupt',
        firstAvailableOwnerCursor: page.cursor,
      });
      return;
    }
    await appendPage(pass, deployment, checkpoint, page);
    after = page.nextCursor;
    if (page.records.length < PAGE) return;
  }
}

/**
 * A source whose journal has not moved since this process last read it,
 * asked from the same cursor, cannot answer anything new. Skipping it is
 * the same principle as the inventory memo and the quiet cursor poll: a
 * read that learns nothing costs nothing.
 */
async function walkSource(
  pass: Pass,
  deployment: Source,
  checkpoint: SourceCheckpoint,
): Promise<void> {
  const identityNow = await journalIdentity(checkpoint.runtimeRoot);
  const walked = pass.walkedJournals.get(checkpoint.runtimeRoot);
  if (
    identityNow !== null &&
    walked !== undefined &&
    walked.identity === identityNow &&
    walked.ownerCursor === checkpoint.ownerCursor
  )
    return;
  /*
   * A journal behind what the node read of it was removed, or removed and begun again: read on
   * from the old cursor it would give only its records after that cursor, and lose the ones before
   * it without a word. The source holds until its owner seals the loss (`observation-journal-reseal`).
   */
  if (await observationJournalRegression(checkpoint))
    report(pass, deployment.identity, {
      status: 'unavailable',
      reason: 'source-unavailable',
      firstAvailableOwnerCursor: null,
    });
  else await walkJournal(pass, deployment, checkpoint);
  /*
   * Remembered as it looked BEFORE the walk: a journal that grew while it was
   * being read is remembered as the older shape, so the next pass reads it
   * again. The memory may cost one extra walk; it must never skip one.
   */
  if (identityNow !== null) {
    pass.walkedJournals.set(checkpoint.runtimeRoot, {
      identity: identityNow,
      ownerCursor: checkpoint.ownerCursor,
    });
  }
}

/** Desired state governs from the moment it names the deployment; sources no one names retire. */
function retireUnnamedSources(pass: Pass, catalogKeys: Set<string>): number {
  let retired = 0;
  for (const [key, checkpoint] of Object.entries(pass.state.checkpoints)) {
    if (catalogKeys.has(key)) checkpoint.accepted = false;
    if (checkpoint.active && !pass.active.has(key)) {
      checkpoint.active = false;
      retired += 1;
    }
  }
  return retired;
}

/**
 * Run one reconcile pass over the state, under the locks the caller holds, and write
 * the state back only if the pass changed something.
 */
export async function reconcileSources(input: {
  catalogFile: string;
  stateRoot: string;
  retainedRecords: number;
  walkedJournals: WalkedJournals;
  catalog: Catalog;
  cutoverDirectory: string;
}) {
  const { stateRoot, catalog, retainedRecords } = input;
  const { state, acceptedProjections } = await readState(stateRoot, {
    captureAcceptedProjections: true,
  });
  /*
   * Asked on the pass, not only on the write.
   *
   * Collecting debris inside `writeState` looked sufficient and was not: a pass
   * that learns nothing does not write, on purpose, so on a quiet node nothing
   * ever collected anything. Measured after rollout — the resident restarted on
   * the new version, the index had not been written for two and a half hours,
   * and all thirty-eight abandoned temporaries were still there. The pass is
   * where hygiene belongs, and its own ten-minute interval keeps it cheap.
   */
  await collectAbandonedTemporaries(stateRoot, Date.now());
  /*
   * What the state looked like before this pass touched anything.
   *
   * `JSON.stringify` rather than the canonical form on purpose: this is an
   * equality test against the same object in the same process, where key
   * order cannot drift, and the canonical form costs three times as much on
   * the state this exists to stop rewriting.
   */
  const stateBefore = JSON.stringify(state);
  const lineages = observationLineages(
    catalog,
    await readIdentityCutoverReceipts(input.cutoverDirectory),
    state.cutoverHistory,
  );
  await rebindRetainedObservationSources(stateRoot, state, acceptedProjections, lineages);
  const pass: Pass = {
    stateRoot,
    state,
    lineages,
    walkedJournals: input.walkedJournals,
    seenIdentities: new Set(),
    seenRoots: new Map(),
    active: new Set(),
    inspectedSources: 0,
    appendedRecords: 0,
    duplicateRecords: 0,
  };
  const { catalogKeys, deployments } = sourcesOf(catalog, state);
  for (const deployment of deployments) {
    const checkpoint = await followSource(pass, deployment);
    if (checkpoint) await walkSource(pass, deployment, checkpoint);
  }
  const retiredSources = retireUnnamedSources(pass, catalogKeys);
  const expiredSourceKeys = new Set(
    state.records
      .slice(0, Math.max(0, state.records.length - retainedRecords))
      .filter((record) => record.kind === 'event')
      .map((record) => record.dedupeKey),
  );
  const discardedRecords = retainObservationRecords(state, retainedRecords);
  /*
   * A pass that learned nothing writes nothing.
   *
   * This write was unconditional, and the check for new records happened
   * below it, where the only question was whether to send a notification.
   * So a node with no new observations still revalidated its whole index
   * through the schema, canonicalised it — the most expensive stage of the
   * three — wrote every byte and fsynced, once per reconcile, holding the
   * same kernel lock every read has to wait on. Measured on a production
   * node: the index was rewritten every fifteen seconds at exactly the same
   * size for hours, while reading it costs 28ms and the reads queued behind
   * that write averaged 1486ms with spikes to 7952ms.
   */
  const changed =
    pass.appendedRecords > 0 ||
    retiredSources > 0 ||
    discardedRecords > 0 ||
    JSON.stringify(state) !== stateBefore;
  if (changed) {
    await writeState(stateRoot, state);
    await pruneNodeReleaseSourceArtifacts(stateRoot, expiredSourceKeys);
  }
  const latest = state.records.at(-1);
  return {
    catalogRevision: catalog.revision,
    inspectedSources: pass.inspectedSources,
    appendedRecords: pass.appendedRecords,
    duplicateRecords: pass.duplicateRecords,
    retiredSources,
    nextCursor: latest ? recordCursor(latest) : undefined,
  };
}
