import { randomUUID } from 'node:crypto';
import { readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../../src/absolute-path.ts';
import {
  canonicalDigest,
  GitShaSchema,
  lstatOrNull,
  parseJsonOrNull,
  presenceOf,
  ReleaseTransactionStageSchema,
} from '../../../../src/index.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import type { StageCapture } from '../../engine/command.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { appendPublicationEvent } from '../../publication/observation.ts';
import type { PublicationRun } from '../../publication/observation-contract.ts';
import { readPublicationRuns } from '../../publication/runs-read.ts';
import {
  checkGateScopeGone,
  hasRecordedControllerOutcome,
  probeTransactionLockFree,
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
  readOwnedRegularFile,
  statOwnedDirectory,
  withTransactionLock,
} from './abandoned-release-transaction-io.ts';
import { recordNodePublication } from './publication-registry.ts';

const OWNER_PROFILE_MAX_BYTES = 65_536;
const STATE_FILE_MAX_BYTES = 1_048_576;
const ARCHIVE_SUFFIX_ATTEMPTS = 4;

const ReleaseOwnerProfileRootsSchema = z.looseObject({
  schemaVersion: z.literal(2),
  stateRoot: absolutePath(),
  channel: z.string().min(1),
});

export const AbandonedReleaseTransactionSchema = z.strictObject({
  version: ReleaseVersionSchema,
  invocationId: z.uuid(),
  candidateSha: GitShaSchema,
  stage: ReleaseTransactionStageSchema,
  published: z.boolean(),
  archivedAt: z.string().nullable(),
});
type AbandonedReleaseTransaction = z.infer<typeof AbandonedReleaseTransactionSchema>;

interface PublicationSnapshot {
  runs: Map<string, PublicationRun>;
  cursor: string | null;
}

/**
 * Only `candidate-sealed` and `gates-running` with zero published external artifacts can be
 * automatically closed as dead: `gates-passed` is a legitimate `--gates-only` stop awaiting resume.
 */
function isReconcilableDeadState(
  state: ReleaseTransactionState,
  expectedVersion: string,
): boolean {
  return (
    state.version === expectedVersion &&
    (state.state === 'candidate-sealed' || state.state === 'gates-running') &&
    state.tagObject === null &&
    state.suiteDigest === null &&
    state.releaseDigest === null &&
    state.receiptDigest === null &&
    state.channelStatementDigest === null &&
    state.channelRevision === null
  );
}

async function readCandidateState(
  dir: string,
  version: string,
  expectedUid: number,
): Promise<ReleaseTransactionState | null> {
  const read = await readOwnedRegularFile(
    path.join(dir, 'state.json'),
    expectedUid,
    STATE_FILE_MAX_BYTES,
  );
  if (read.status !== 'ok') {
    if (read.status === 'unavailable')
      console.error(`Abandoned release transaction skipped (${version}): ${read.reason}`);
    return null;
  }
  const parsed = ReleaseTransactionStateSchema.safeParse(parseJsonOrNull(read.text));
  if (!parsed.success) {
    console.error(`Abandoned release transaction skipped (${version}): invalid state`);
    return null;
  }
  return isReconcilableDeadState(parsed.data, version) ? parsed.data : null;
}

/**
 * Walks the publication journal to its head (or advances an existing snapshot from its tail
 * cursor inside `transaction.lock` to prevent TOCTOU races with a controller that just finished).
 */
async function advancePublicationSnapshot(
  publicationRoot: string,
  snapshot: PublicationSnapshot = { runs: new Map(), cursor: null },
  /** Told why the journal could not be walked; the caller decides who else hears it. */
  unreadable: (reason: string) => void = () => {},
): Promise<PublicationSnapshot | null> {
  const refuse = (reason: string) => {
    console.error(`Abandoned release transactions skipped: ${reason}`);
    unreadable(reason);
    return null;
  };
  let cursor = snapshot.cursor;
  for (;;) {
    const page = await readPublicationRuns({
      root: publicationRoot,
      cursor,
      limit: 500,
      strict: true,
    });
    if (page.status !== 'ok') return refuse(`publication journal status ${page.status}`);
    for (const run of page.runs) snapshot.runs.set(run.invocationId, run);
    snapshot.cursor = page.nextCursor;
    if (page.complete || page.recordsRead === 0) return snapshot;
    if (page.nextCursor === null || page.nextCursor === cursor)
      return refuse('publication journal cursor stalled');
    cursor = page.nextCursor;
  }
}

async function archiveDeadAttemptDirectory(
  stateRoot: string,
  dir: string,
  state: Pick<ReleaseTransactionState, 'version' | 'candidateSha'>,
): Promise<string | null> {
  const prefix = `abandoned-${state.version}-${state.candidateSha.slice(0, 8)}-`;
  for (let attempt = 0; attempt < ARCHIVE_SUFFIX_ATTEMPTS; attempt += 1) {
    const archive = path.join(stateRoot, `${prefix}${randomUUID().slice(0, 8)}`);
    if ((await lstatOrNull(archive)) !== null) continue;
    await rename(dir, archive);
    return archive;
  }
  console.error(
    `Abandoned release transaction archive skipped (${state.version}): archive path collision`,
  );
  return null;
}

interface DeadTransactionCandidate {
  state: ReleaseTransactionState;
  scopeUnit: string | null;
  existingRun: PublicationRun;
  outcomePresence: 'present' | 'absent';
}

async function inspectDeadTransactionCandidate(input: {
  dir: string;
  version: string;
  expectedUid: number;
  publicationRoot: string;
  snapshot: PublicationSnapshot;
  captureScope?: StageCapture;
}): Promise<DeadTransactionCandidate | null> {
  const state = await readCandidateState(input.dir, input.version, input.expectedUid);
  if (state === null) return null;
  const scope = await checkGateScopeGone({
    dir: input.dir,
    expectedUid: input.expectedUid,
    ...(input.captureScope ? { captureScope: input.captureScope } : {}),
  });
  if (!scope.ok) return null;
  const refreshed = await advancePublicationSnapshot(
    input.publicationRoot,
    input.snapshot,
  );
  if (refreshed === null) return null;
  const existingRun = refreshed.runs.get(state.invocationId);
  if (
    existingRun === undefined ||
    existingRun.state !== 'running' ||
    existingRun.sha !== state.candidateSha ||
    existingRun.version !== state.version
  )
    return null;
  const outcomePresence = await hasRecordedControllerOutcome(
    input.dir,
    state.transitionDigest,
    input.expectedUid,
  );
  if (outcomePresence === 'unreadable') return null;
  return { state, scopeUnit: scope.unit, existingRun, outcomePresence };
}

async function closeOneDeadTransaction(input: {
  stateRoot: string;
  channel: string;
  dir: string;
  version: string;
  expectedUid: number;
  publicationRoot: string;
  nodeStateRoot: string;
  snapshot: PublicationSnapshot;
  observedAt: string;
  captureScope?: StageCapture;
}): Promise<AbandonedReleaseTransaction | null> {
  const candidate = await inspectDeadTransactionCandidate({
    dir: input.dir,
    version: input.version,
    expectedUid: input.expectedUid,
    publicationRoot: input.publicationRoot,
    snapshot: input.snapshot,
    ...(input.captureScope ? { captureScope: input.captureScope } : {}),
  });
  if (candidate === null) return null;
  const { state, scopeUnit, existingRun, outcomePresence } = candidate;
  const detail =
    `reconciled after controller exit at ${state.state}: transaction.lock released` +
    (scopeUnit ? ` and ${scopeUnit} gone` : '');
  const transitionKey = canonicalDigest({
    transitionDigest: state.transitionDigest,
    outcome: 'failed',
    detail,
  });
  const plannedStages = [...existingRun.plannedStages];
  const releaseContent = state.releaseContent ?? existingRun.releaseContent;
  await appendPublicationEvent({
    root: input.publicationRoot,
    run: {
      identity: existingRun.identity,
      invocationId: existingRun.invocationId,
      sha: existingRun.sha,
      version: existingRun.version,
      tag: existingRun.tag,
      plannedStages,
      ...(existingRun.productRelease
        ? { productRelease: existingRun.productRelease }
        : {}),
      ...(releaseContent ? { releaseContent } : {}),
      ...(existingRun.releaseIntent ? { releaseIntent: existingRun.releaseIntent } : {}),
      evidence: existingRun.evidence,
    },
    transition: {
      stage: state.state,
      state: 'failed',
      transitionOrdinal: plannedStages.indexOf(state.state) + 1,
      transitionKey,
      occurredAt: input.observedAt,
      detail,
    },
  });
  await recordNodePublication({
    stateRoot: input.nodeStateRoot,
    publication: {
      version: state.version,
      candidateSha: state.candidateSha,
      channel: input.channel,
      boundary: state.state,
      verified: false,
      tagObject: state.tagObject,
      suiteDigest: state.suiteDigest,
      channelRevision: state.channelRevision,
      sealedAt: state.sealedAt,
      recordedAt: input.observedAt,
      detail,
    },
  }).catch((cause: unknown) => {
    // tolerates: publication journal already carries the terminal outcome; node registry failure is reported, not fatal.
    console.error(`Abandoned release node publication unrecorded: ${cause}`);
  });
  const archivedAt =
    outcomePresence === 'absent'
      ? await archiveDeadAttemptDirectory(input.stateRoot, input.dir, state)
      : null;
  return AbandonedReleaseTransactionSchema.parse({
    version: state.version,
    invocationId: state.invocationId,
    candidateSha: state.candidateSha,
    stage: state.state,
    published: true,
    archivedAt,
  });
}

/** What a reconciliation closed, and why it examined nothing when it could not. */
export interface AbandonedReleaseTransactionsReconciliation {
  transactions: AbandonedReleaseTransaction[];
  /** Dead attempts may be waiting, and this is why none was judged; `null` when the node was examined. */
  notExamined: string | null;
}

export async function reconcileAbandonedReleaseTransactions(input: {
  releaseOwnerProfileFile?: string | null;
  targetRoot?: string;
  publicationRoot?: string;
  nodeStateRoot?: string;
  expectedOwnerUid?: number;
  dryRun?: boolean;
  now?: () => Date;
  captureScope?: StageCapture;
  platform?: NodeJS.Platform;
}): Promise<AbandonedReleaseTransactionsReconciliation> {
  const nothing: AbandonedReleaseTransactionsReconciliation = {
    transactions: [],
    notExamined: null,
  };
  const notExamined = (reason: string): AbandonedReleaseTransactionsReconciliation => {
    console.error(`Abandoned release transactions were not examined: ${reason}`);
    return { transactions: [], notExamined: reason };
  };
  if (input.releaseOwnerProfileFile === null) return nothing;
  const platform = input.platform ?? process.platform;
  if (input.releaseOwnerProfileFile === undefined && platform !== 'linux') return nothing;
  const expectedUid = input.expectedOwnerUid ?? 0;
  const profileFile =
    input.releaseOwnerProfileFile ??
    path.join(
      nodeTargetRoot({ targetRoot: input.targetRoot }),
      'etc/stitchdevkit/release-owner.json',
    );
  const profileRead = await readOwnedRegularFile(
    profileFile,
    expectedUid,
    OWNER_PROFILE_MAX_BYTES,
  );
  if (profileRead.status === 'absent') return nothing;
  if (profileRead.status === 'unavailable') return notExamined(profileRead.reason);
  const profile = ReleaseOwnerProfileRootsSchema.safeParse(
    parseJsonOrNull(profileRead.text),
  );
  if (!profile.success) return notExamined(`invalid owner profile ${profileFile}`);
  const stateRoot = profile.data.stateRoot;
  const rootDir = await statOwnedDirectory(stateRoot, expectedUid);
  if (rootDir.status === 'absent') return nothing;
  if (rootDir.status === 'unavailable') return notExamined(rootDir.reason);
  const listed = await presenceOf(() => readdir(stateRoot, { withFileTypes: true }));
  if (listed.status === 'absent') return nothing;
  if (listed.status === 'unavailable') return notExamined(String(listed.cause));
  const prefiltered: Array<{
    version: string;
    dir: string;
    dirIdentity: { dev: number; ino: number };
  }> = [];
  for (const entry of listed.value.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !ReleaseVersionSchema.safeParse(entry.name).success)
      continue;
    const dir = path.join(stateRoot, entry.name);
    const checkedDir = await statOwnedDirectory(dir, expectedUid);
    if (checkedDir.status !== 'ok') continue;
    const state = await readCandidateState(dir, entry.name, expectedUid);
    if (state !== null)
      prefiltered.push({ version: entry.name, dir, dirIdentity: checkedDir });
  }
  if (prefiltered.length === 0) return nothing;

  const platformPaths = hostAppsPlatformPaths({ targetRoot: input.targetRoot, platform });
  const publicationRoot = input.publicationRoot ?? platformPaths.publicationRoot;
  const nodeStateRoot = input.nodeStateRoot ?? platformPaths.stateRoot;
  /*
   * Dead attempts are waiting and the journal that tells a running attempt from a finished one
   * cannot be read: nothing is closed, and the answer says so, because until the journal reads
   * again these attempts stay open and nothing else will name the reason.
   */
  let journalRefusal: string | null = null;
  const snapshot = await advancePublicationSnapshot(
    publicationRoot,
    undefined,
    (reason) => {
      journalRefusal = reason;
    },
  ).catch((cause: unknown) => {
    // tolerates: an unreadable publication journal cannot distinguish running from terminal attempts; fail closed and skip closing.
    journalRefusal = `publication journal unreadable: ${cause}`;
    console.error(`Abandoned release transactions skipped: ${journalRefusal}`);
    return null;
  });
  if (snapshot === null)
    return {
      transactions: [],
      notExamined: journalRefusal ?? 'publication journal unreadable',
    };

  const dryRun = input.dryRun ?? false;
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  const closed: AbandonedReleaseTransaction[] = [];
  for (const candidate of prefiltered) {
    const lockFile = path.join(candidate.dir, 'transaction.lock');
    try {
      if (dryRun) {
        const lockFree = await probeTransactionLockFree({
          dir: candidate.dir,
          dirIdentity: candidate.dirIdentity,
          lockFile,
          expectedUid,
        });
        if (!lockFree) continue;
        const inspected = await inspectDeadTransactionCandidate({
          dir: candidate.dir,
          version: candidate.version,
          expectedUid,
          publicationRoot,
          snapshot,
          ...(input.captureScope ? { captureScope: input.captureScope } : {}),
        });
        if (inspected !== null) {
          closed.push(
            AbandonedReleaseTransactionSchema.parse({
              version: inspected.state.version,
              invocationId: inspected.state.invocationId,
              candidateSha: inspected.state.candidateSha,
              stage: inspected.state.state,
              published: false,
              archivedAt: null,
            }),
          );
        }
        continue;
      }
      const outcome = await withTransactionLock({
        dir: candidate.dir,
        dirIdentity: candidate.dirIdentity,
        lockFile,
        expectedUid,
        action: () =>
          closeOneDeadTransaction({
            stateRoot,
            channel: profile.data.channel,
            dir: candidate.dir,
            version: candidate.version,
            expectedUid,
            publicationRoot,
            nodeStateRoot,
            snapshot,
            observedAt,
            ...(input.captureScope ? { captureScope: input.captureScope } : {}),
          }),
      });
      if (outcome.acquired && outcome.value !== null) closed.push(outcome.value);
    } catch (cause) {
      console.error(
        `Abandoned release transaction failed (${candidate.version}): ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }
  return { transactions: closed, notExamined: null };
}
