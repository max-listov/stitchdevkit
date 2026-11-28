import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { assertReleaseContentIdentity, type ReleaseContent } from 'stitchdevkit/release';
import { durableFiles } from '../../packages/sdk/src/durable-file.ts';
import { publishImmutableManifest } from '../../packages/sdk/src/release-origin-storage-write.ts';
import {
  RELEASE_TRANSACTION_STAGES,
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
  ReleaseTransitionRecordSchema,
} from './contract.ts';
import { createCanonicalReleaseObservationStore } from './observation.ts';
import { projectCanonicalReleaseTransition } from './publication-projection.ts';

export interface ReleaseJournalIdentity {
  root: string;
  version: string;
  candidateSha: string;
  intentDigest: string;
  sealedAt: string;
  expectedUid?: number;
  mirrorEnabled?: boolean;
  publicationRoot?: string;
  repositoryRoot?: string;
  releaseContent?: ReleaseContent;
}

export type ReleaseJournalPersistBoundary =
  | 'after-state'
  | 'after-journal-staged'
  | 'after-journal-published';

async function readBoundedRootFile(file: string, expectedUid: number): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== expectedUid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size < 1 ||
      metadata.size > 1_048_576
    ) {
      throw new Error(`Release journal file contract failed: ${file}`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

function stateEvidence(state: ReleaseTransactionState): unknown {
  const {
    transitionRevision: _transitionRevision,
    previousTransitionDigest: _previousTransitionDigest,
    transitionDigest: _transitionDigest,
    ...evidence
  } = state;
  return evidence;
}

export async function persistReleaseState(
  identity: ReleaseJournalIdentity,
  state: ReleaseTransactionState,
  afterBoundary?: (boundary: ReleaseJournalPersistBoundary) => void,
): Promise<void> {
  const record = ReleaseTransitionRecordSchema.parse({
    schemaVersion: 1,
    invocationId: state.invocationId,
    revision: state.transitionRevision,
    previousDigest: state.previousTransitionDigest,
    state: state.state,
    recordedAt: state.updatedAt,
    evidenceDigest: canonicalDigest(stateEvidence(state)),
    recordDigest: state.transitionDigest,
  });
  const journalFile = path.join(
    identity.root,
    'journal',
    `${state.transitionRevision.toString().padStart(12, '0')}.json`,
  );
  const stagedJournalFile = `${journalFile}.${process.pid}.next`;
  await durableFiles.replace(
    `${JSON.stringify(ReleaseTransactionStateSchema.parse(state), null, 2)}\n`,
    path.join(identity.root, 'state.json'),
  );
  afterBoundary?.('after-state');
  await durableFiles.replace(`${JSON.stringify(record, null, 2)}\n`, stagedJournalFile);
  afterBoundary?.('after-journal-staged');
  try {
    await publishImmutableManifest(stagedJournalFile, journalFile);
    afterBoundary?.('after-journal-published');
  } finally {
    await rm(stagedJournalFile, { force: true });
  }
  /* The journal above is the durable record; its observation may fail without failing the transition, and says so. */
  await createCanonicalReleaseObservationStore({
    stateRoot: path.dirname(identity.root),
    expectedUid: identity.expectedUid,
    mirrorEnabled: identity.mirrorEnabled,
  })
    .capture(state)
    .catch((cause: unknown) =>
      console.error('release-transaction-record-failed: observation capture', cause),
    );
  if (identity.publicationRoot) {
    await projectCanonicalReleaseTransition({
      publicationRoot: identity.publicationRoot,
      state,
      ...(identity.repositoryRoot ? { repositoryRoot: identity.repositoryRoot } : {}),
    }).catch((cause: unknown) =>
      console.error('release-transaction-record-failed: publication projection', cause),
    );
  }
}

export async function transitionReleaseState(
  identity: ReleaseJournalIdentity,
  state: ReleaseTransactionState,
  next: ReleaseTransactionState['state'],
  patch: Partial<ReleaseTransactionState> = {},
  afterBoundary?: (boundary: ReleaseJournalPersistBoundary) => void,
): Promise<ReleaseTransactionState> {
  const currentIndex = RELEASE_TRANSACTION_STAGES.indexOf(state.state);
  const nextIndex = RELEASE_TRANSACTION_STAGES.indexOf(next);
  if (nextIndex <= currentIndex || nextIndex > currentIndex + 1) {
    throw new Error(`Illegal release transition ${state.state} -> ${next}`);
  }
  const recordedAt = new Date().toISOString();
  const transitionRevision = state.transitionRevision + 1;
  const stateWithoutDigest = {
    ...state,
    ...patch,
    state: next,
    updatedAt: recordedAt,
    transitionRevision,
    previousTransitionDigest: state.transitionDigest,
  };
  const transitionContent = {
    schemaVersion: 1,
    invocationId: state.invocationId,
    revision: transitionRevision,
    previousDigest: state.transitionDigest,
    state: next,
    recordedAt,
    evidenceDigest: canonicalDigest(stateEvidence(stateWithoutDigest)),
  };
  const updated = ReleaseTransactionStateSchema.parse({
    ...stateWithoutDigest,
    transitionDigest: canonicalDigest(transitionContent),
  });
  await persistReleaseState(identity, updated, afterBoundary);
  return updated;
}

/**
 * The stage this candidate's transaction has recorded, read and nothing else: `null` when it has
 * recorded none, or when the recorded state belongs to another candidate or version.
 */
export async function recordedReleaseStage(
  identity: Pick<
    ReleaseJournalIdentity,
    'root' | 'candidateSha' | 'version' | 'expectedUid'
  >,
): Promise<ReleaseTransactionState | null> {
  const existing = await readBoundedRootFile(
    path.join(identity.root, 'state.json'),
    identity.expectedUid ?? 0,
  ).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing === null) return null;
  const parsed = ReleaseTransactionStateSchema.parse(JSON.parse(existing));
  return parsed.candidateSha === identity.candidateSha &&
    parsed.version === identity.version
    ? parsed
    : null;
}

export async function loadOrCreateReleaseState(
  identity: ReleaseJournalIdentity,
): Promise<ReleaseTransactionState> {
  const file = path.join(identity.root, 'state.json');
  const expectedUid = identity.expectedUid ?? 0;
  const existing = await readBoundedRootFile(file, expectedUid).catch(
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return null;
      throw error;
    },
  );
  if (existing) {
    const parsed = ReleaseTransactionStateSchema.parse(JSON.parse(existing));
    if (parsed.releaseContent)
      assertReleaseContentIdentity(parsed.releaseContent, {
        sha: identity.candidateSha,
        version: identity.version,
      });
    if (
      parsed.candidateSha !== identity.candidateSha ||
      parsed.version !== identity.version ||
      parsed.intentDigest !== identity.intentDigest
    ) {
      throw new Error(
        'Sealed transaction identity conflicts with owner profile. ' +
          'The sealed attempt names a different candidate, version or intent; abandon it with ' +
          '`bun run release:publish abandon` when it produced no tag, no staged origin, no ' +
          'published version and no promoted channel.',
      );
    }
    await persistReleaseState(identity, parsed);
    let previousDigest: string | null = null;
    for (let revision = 1; revision <= parsed.transitionRevision; revision += 1) {
      const record = ReleaseTransitionRecordSchema.parse(
        JSON.parse(
          await readBoundedRootFile(
            path.join(
              identity.root,
              'journal',
              `${revision.toString().padStart(12, '0')}.json`,
            ),
            expectedUid,
          ),
        ),
      );
      const content = {
        schemaVersion: record.schemaVersion,
        invocationId: record.invocationId,
        revision: record.revision,
        previousDigest: record.previousDigest,
        state: record.state,
        recordedAt: record.recordedAt,
        evidenceDigest: record.evidenceDigest,
      };
      if (
        record.revision !== revision ||
        record.invocationId !== parsed.invocationId ||
        record.previousDigest !== previousDigest ||
        record.recordDigest !== canonicalDigest(content) ||
        (revision === parsed.transitionRevision &&
          record.evidenceDigest !== canonicalDigest(stateEvidence(parsed)))
      ) {
        throw new Error('Durable release transition journal is corrupt or forked');
      }
      previousDigest = record.recordDigest;
    }
    if (previousDigest !== parsed.transitionDigest) {
      throw new Error(
        'Mutable release state disagrees with immutable transition journal',
      );
    }
    return parsed;
  }
  const initialStateWithoutDigest = ReleaseTransactionStateSchema.parse({
    schemaVersion: 1,
    invocationId: randomUUID(),
    version: identity.version,
    candidateSha: identity.candidateSha,
    ...(identity.releaseContent ? { releaseContent: identity.releaseContent } : {}),
    intentDigest: identity.intentDigest,
    state: 'candidate-sealed',
    plannedStages: RELEASE_TRANSACTION_STAGES,
    sealedAt: identity.sealedAt,
    updatedAt: identity.sealedAt,
    tagObject: null,
    suiteDigest: null,
    releaseDigest: null,
    receiptDigest: null,
    channelStatementDigest: null,
    channelRevision: null,
    verificationAt: null,
    transitionRevision: 1,
    transitionDigest: '0'.repeat(64),
    previousTransitionDigest: null,
  });
  const initialTransition = {
    schemaVersion: 1,
    invocationId: initialStateWithoutDigest.invocationId,
    revision: 1,
    previousDigest: null,
    state: 'candidate-sealed',
    recordedAt: identity.sealedAt,
    evidenceDigest: canonicalDigest(stateEvidence(initialStateWithoutDigest)),
  };
  const state = ReleaseTransactionStateSchema.parse({
    ...initialStateWithoutDigest,
    transitionDigest: canonicalDigest(initialTransition),
  });
  await persistReleaseState(identity, state);
  return state;
}
