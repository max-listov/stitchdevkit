import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import { pruneNodeReleaseSourceArtifacts } from '../release/source-artifacts.ts';
import {
  historicalEventLineage,
  observationLineages,
  readIdentityCutoverReceipts,
} from './cutover/observation-cutover-history.ts';
import { observationJournalRegression } from './journal-regression-read.ts';
import { readObservationJournal } from './observation-journal.ts';
import { observationSourceEvidence } from './observation-source-evidence.ts';
import { identityKey } from './release-identity.ts';
import {
  appendControl,
  appendEvent,
  indexRecordsByDedupeKey,
  type RecordDedupeIndex,
  recordCursor,
} from './release-records.ts';
import { rebindRetainedObservationSources } from './release-source-rebind.ts';
import {
  collectAbandonedTemporaries,
  readState,
  retainObservationRecords,
  writeState,
} from './release-state.ts';
import {
  catalogStatKey,
  cutoverSignature,
  type ObservationIndexStateCache,
  type SourceJournalFingerprint,
  sourceJournalFingerprint,
} from './release-state-cache.ts';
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
  readonly recordsByDedupeKey: RecordDedupeIndex;
  readonly lineages: ReturnType<typeof observationLineages>;
  readonly walkedJournals: WalkedJournals;
  readonly seenIdentities: Set<string>;
  readonly seenRoots: Map<string, string>;
  readonly active: Set<string>;
  inspectedSources: number;
  appendedRecords: number;
  duplicateRecords: number;
  walkedJournalCount: number;
  mutated: boolean;
}

type Control = Omit<Parameters<typeof appendControl>[1], 'identity'>;

/** A control record counts as appended only when it was new. */
function report(pass: Pass, identity: Source['identity'], control: Control): void {
  if (appendControl(pass.state, { ...control, identity }, pass.recordsByDedupeKey))
    pass.appendedRecords += 1;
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
  if (!existingCheckpoint || !checkpoint.active) {
    pass.mutated = true;
  }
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
  const deploymentIdentityJson = canonicalJson(deployment.identity);
  for (const [sourceIndex, record] of page.records.entries()) {
    const event = projectObservationSourceRecord(record);
    if (!event.success) {
      report(pass, deployment.identity, {
        status: 'corrupt-record',
        reason: 'source-event-invalid',
        firstAvailableOwnerCursor: record.cursor,
      });
      if (checkpoint.ownerCursor !== record.cursor) {
        checkpoint.ownerCursor = record.cursor;
        pass.mutated = true;
      }
      continue;
    }
    if (
      canonicalJson(event.data.observation) !== deploymentIdentityJson &&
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
      if (checkpoint.ownerCursor !== record.cursor) {
        checkpoint.ownerCursor = record.cursor;
        pass.mutated = true;
      }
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
      pass.recordsByDedupeKey,
    );
    if (appended === 'duplicate') pass.duplicateRecords += 1;
    else if (appended !== 'retained-refusal') pass.appendedRecords += 1;
    if (checkpoint.ownerCursor !== record.cursor) {
      checkpoint.ownerCursor = record.cursor;
      pass.mutated = true;
    }
  }
}

/** Read one journal page by page from the checkpoint's cursor, recovering from one expired cursor. */
async function walkJournal(
  pass: Pass,
  deployment: Source,
  checkpoint: SourceCheckpoint,
): Promise<boolean> {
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
      return false;
    }
    if (page.status === 'expired-cursor') {
      report(pass, deployment.identity, {
        status: 'gap',
        reason: 'source-cursor-expired',
        firstAvailableOwnerCursor: page.firstAvailableCursor,
      });
      if (recoveredExpiry) return false;
      recoveredExpiry = true;
      after = null;
      if (checkpoint.ownerCursor !== null) {
        checkpoint.ownerCursor = null;
        pass.mutated = true;
      }
      continue;
    }
    if (page.status === 'corrupt-record') {
      report(pass, deployment.identity, {
        status: 'corrupt-record',
        reason: 'source-record-corrupt',
        firstAvailableOwnerCursor: page.cursor,
      });
      return false;
    }
    await appendPage(pass, deployment, checkpoint, page);
    after = page.nextCursor;
    if (page.records.length < PAGE) return true;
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
  identityNow: string | null,
): Promise<boolean> {
  const walked = pass.walkedJournals.get(checkpoint.runtimeRoot);
  if (
    identityNow !== null &&
    walked !== undefined &&
    walked.identity === identityNow &&
    walked.ownerCursor === checkpoint.ownerCursor
  )
    return true;
  pass.walkedJournalCount += 1;
  let healthy = true;
  /*
   * A journal behind what the node read of it was removed, or removed and begun again: read on
   * from the old cursor it would give only its records after that cursor, and lose the ones before
   * it without a word. The source holds until its owner seals the loss (`observation-journal-reseal`).
   */
  if (await observationJournalRegression(checkpoint)) {
    healthy = false;
    report(pass, deployment.identity, {
      status: 'unavailable',
      reason: 'source-unavailable',
      firstAvailableOwnerCursor: null,
    });
  } else {
    healthy = await walkJournal(pass, deployment, checkpoint);
  }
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
  return healthy;
}

/** Desired state governs from the moment it names the deployment; sources no one names retire. */
function retireUnnamedSources(
  pass: Pass,
  catalogKeys: Set<string>,
): { retiredSources: number; mutated: boolean } {
  let retiredSources = 0;
  let mutated = false;
  for (const [key, checkpoint] of Object.entries(pass.state.checkpoints)) {
    if (catalogKeys.has(key) && checkpoint.accepted) {
      checkpoint.accepted = false;
      mutated = true;
    }
    if (checkpoint.active && !pass.active.has(key)) {
      checkpoint.active = false;
      retiredSources += 1;
      mutated = true;
    }
  }
  return { retiredSources, mutated };
}

/**
 * Run one reconcile pass over the state, under the locks the caller holds, and write
 * the state back only if the pass changed something.
 */
export async function reconcileSources(input: {
  catalogFile: string;
  stateRoot: string;
  retainedRecords: number;
  retainedBytes?: number;
  walkedJournals: WalkedJournals;
  cutoverDirectory: string;
  stateCache?: ObservationIndexStateCache;
}) {
  const { stateRoot, retainedRecords, retainedBytes, stateCache } = input;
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
  const quietHit = stateCache
    ? await stateCache.checkQuietReconcile({
        stateRoot,
        catalogFile: input.catalogFile,
        cutoverDirectory: input.cutoverDirectory,
      })
    : null;
  if (quietHit) {
    const latest = quietHit.state.records.at(-1);
    return {
      catalogRevision: quietHit.snapshot.catalogRevision,
      inspectedSources: quietHit.snapshot.inspectedSources,
      appendedRecords: 0,
      duplicateRecords: 0,
      discardedRecords: 0,
      retiredSources: 0,
      walkedJournals: 0,
      nextCursor: latest ? recordCursor(latest) : undefined,
      state: quietHit.state,
      unknownKeys: quietHit.unknownKeys,
    };
  }
  const known = (await stateCache?.takeForReconcile(stateRoot)) ?? null;
  stateCache?.invalidate();
  const [preCatalogStatKey, preCutoverSignature] = stateCache
    ? await Promise.all([
        catalogStatKey(input.catalogFile),
        cutoverSignature(input.cutoverDirectory),
      ])
    : [null, null];
  const catalog = await readHostAppsCatalog(input.catalogFile);
  const { state, acceptedProjections, unknownKeys } =
    known ?? (await readState(stateRoot, { captureAcceptedProjections: true }));
  const lineages = observationLineages(
    catalog,
    await readIdentityCutoverReceipts(input.cutoverDirectory),
    state.cutoverHistory,
  );
  const reboundMutated = await rebindRetainedObservationSources(
    stateRoot,
    state,
    acceptedProjections,
    lineages,
  );
  const pass: Pass = {
    stateRoot,
    state,
    recordsByDedupeKey: indexRecordsByDedupeKey(state),
    lineages,
    walkedJournals: input.walkedJournals,
    seenIdentities: new Set(),
    seenRoots: new Map(),
    active: new Set(),
    inspectedSources: 0,
    appendedRecords: 0,
    duplicateRecords: 0,
    walkedJournalCount: 0,
    mutated: false,
  };
  const { catalogKeys, deployments } = sourcesOf(catalog, state);
  const sourceFingerprints: SourceJournalFingerprint[] = [];
  let allSourcesQuietEligible = true;
  for (const deployment of deployments) {
    const checkpoint = await followSource(pass, deployment);
    if (!checkpoint) {
      allSourcesQuietEligible = false;
      continue;
    }
    const preWalkFingerprint = await sourceJournalFingerprint(checkpoint.runtimeRoot);
    if (preWalkFingerprint === null) {
      allSourcesQuietEligible = false;
    } else {
      sourceFingerprints.push({
        runtimeRoot: checkpoint.runtimeRoot,
        fingerprint: preWalkFingerprint,
      });
    }
    const healthy = await walkSource(pass, deployment, checkpoint, preWalkFingerprint);
    if (!healthy) {
      allSourcesQuietEligible = false;
    }
  }
  const retired = retireUnnamedSources(pass, catalogKeys);
  const retained = retainObservationRecords(state, retainedRecords, retainedBytes);
  const changed =
    reboundMutated ||
    pass.mutated ||
    retired.mutated ||
    pass.appendedRecords > 0 ||
    pass.duplicateRecords > 0 ||
    retired.retiredSources > 0 ||
    retained.discarded > 0;
  if (changed) {
    await writeState(stateRoot, state, stateCache?.encodedRecords);
    await pruneNodeReleaseSourceArtifacts(stateRoot, retained.expiredSourceKeys);
  }
  const finalUnknownKeys = changed ? [] : unknownKeys;
  if (stateCache) {
    await stateCache.storeAfterReconcile({
      stateRoot,
      state,
      unknownKeys: finalUnknownKeys,
      eligible: allSourcesQuietEligible,
      catalogStatKey: preCatalogStatKey,
      cutoverSignature: preCutoverSignature,
      sourceJournalFingerprints: sourceFingerprints,
      catalogRevision: catalog.revision,
      inspectedSources: pass.inspectedSources,
    });
  }
  const latest = state.records.at(-1);
  return {
    catalogRevision: catalog.revision,
    inspectedSources: pass.inspectedSources,
    appendedRecords: pass.appendedRecords,
    duplicateRecords: pass.duplicateRecords,
    discardedRecords: retained.discarded,
    retiredSources: retired.retiredSources,
    walkedJournals: pass.walkedJournalCount,
    nextCursor: latest ? recordCursor(latest) : undefined,
    state,
    unknownKeys: finalUnknownKeys,
  };
}
