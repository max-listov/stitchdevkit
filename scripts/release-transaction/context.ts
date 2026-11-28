import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  readDeclaredReleaseContent,
} from 'stitchdevkit/release';
import {
  RELEASE_TRANSACTION_STAGES,
  type ReleaseOwnerProfile,
  type ReleaseTransactionState,
} from './contract.ts';
import type { TransactionEnvironment } from './environment.ts';
import { createTransactionShell, type TransactionShell } from './host-command.ts';
import {
  loadOrCreateReleaseState,
  type ReleaseJournalIdentity,
  transitionReleaseState,
} from './journal.ts';

/**
 * One transaction: the sealed profile, the machine it runs on and what follows
 * from the two. Every stage takes this and nothing else ambient, so what a stage
 * touches is what it is handed.
 */
export interface TransactionContext {
  profile: ReleaseOwnerProfile;
  environment: TransactionEnvironment;
  /** `<state root>/<version>`: the journal, state, logs and scratch of this version. */
  root: string;
  shell: TransactionShell;
}

export function createTransactionContext(
  profile: ReleaseOwnerProfile,
  environment: TransactionEnvironment,
): TransactionContext {
  return {
    profile,
    environment,
    root: path.join(profile.stateRoot, profile.version),
    shell: createTransactionShell(environment.host, profile),
  };
}

function journalIdentity(tx: TransactionContext): ReleaseJournalIdentity {
  return {
    root: tx.root,
    version: tx.profile.version,
    candidateSha: tx.profile.candidateSha,
    intentDigest: canonicalDigest(tx.profile),
    sealedAt: tx.profile.sealedAt,
    expectedUid: tx.environment.ownerUid,
    mirrorEnabled: tx.profile.mirror.enabled,
    publicationRoot: tx.environment.publicationRoot,
    repositoryRoot: tx.profile.repositoryRoot,
  };
}

export async function transition(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  next: ReleaseTransactionState['state'],
  patch: Partial<ReleaseTransactionState> = {},
): Promise<ReleaseTransactionState> {
  return await transitionReleaseState(journalIdentity(tx), state, next, patch);
}

export async function loadOrCreateState(
  tx: TransactionContext,
): Promise<ReleaseTransactionState> {
  const releaseContent = await readDeclaredReleaseContent({
    repositoryRoot: tx.profile.repositoryRoot,
    sha: tx.profile.candidateSha,
  });
  assertReleaseContentIdentity(releaseContent, {
    sha: tx.profile.candidateSha,
    version: tx.profile.version,
  });
  assertReleaseContentNotes(releaseContent);
  return await loadOrCreateReleaseState({ ...journalIdentity(tx), releaseContent });
}

/**
 * Whether the work that produces `stage` still has to be done.
 *
 * A resumed transaction reads its recorded state and runs only the stages that
 * state has not yet passed; naming the stage a step produces keeps the resume
 * ladder readable as a list of what is produced, in order.
 */
export function stageIsPending(
  state: ReleaseTransactionState,
  stage: ReleaseTransactionState['state'],
): boolean {
  return (
    RELEASE_TRANSACTION_STAGES.indexOf(state.state) <
    RELEASE_TRANSACTION_STAGES.indexOf(stage)
  );
}
