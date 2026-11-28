import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalDigest,
  publishReleaseOriginVersion,
  type ReleaseOriginManifest,
} from 'stitchdevkit';
import { durableFiles } from '../../packages/sdk/src/durable-file.ts';
import { createExactAnnotatedTag } from './annotated-tag.ts';
import {
  assertCandidateWorkspace,
  ensureCandidateWorktree,
  syncAnnotatedTagToWorkspace,
} from './candidate-workspace.ts';
import {
  loadOrCreateState,
  stageIsPending,
  type TransactionContext,
  transition,
} from './context.ts';
import {
  type ReleaseReceipt,
  ReleaseReceiptSchema,
  type ReleaseTransactionOutcome,
  type ReleaseTransactionState,
} from './contract.ts';
import { runGates } from './gate-run.ts';
import { readRootOwnedFileIfPresent } from './io.ts';
import {
  packAndStageOrigin,
  promoteChannel,
  readPublishedManifest,
  readStagedManifest,
  stagedManifestPath,
  verifyOriginIndependently,
} from './origin-stages.ts';
import { receiptContent, signReceipt } from './receipt-issue.ts';
import { verifyTerminalReceipt } from './receipt-verification.ts';
import { describeReleaseBudget, releaseBudgetRefusal } from './release-budget.ts';
import { loadSigner } from './signing-identity.ts';
import { candidateTaskResults } from './task-result-intent.ts';
import {
  assertFrozenTaskResultComposition,
  finishPublishedTaskResults,
} from './task-results.ts';
import { observeTerminal, recordPublication } from './terminal-records.ts';

/**
 * A transaction that already holds a durable receipt is not run again. The receipt
 * is verified against the machine as it is now — signature, tag, origin, channel
 * statement — and replayed as the outcome; a state that lags the receipt is
 * brought to `release-verified`.
 */
async function replayVerifiedReceipt(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  publicKeyPem: string,
): Promise<ReleaseTransactionOutcome | null> {
  const prior = await readRootOwnedFileIfPresent(
    receiptFile(tx),
    undefined,
    tx.environment.ownerUid,
  );
  if (!prior) return null;
  const receipt = ReleaseReceiptSchema.parse(JSON.parse(prior));
  const verification = await verifyTerminalReceipt({
    profile: tx.profile,
    receipt,
    publicKeyPem,
    host: tx.environment.host,
  });
  if (!verification.verified) {
    throw new Error(
      `Durable terminal receipt failed independent verification: ${verification.reason}`,
    );
  }
  const verified =
    state.state === 'release-verified'
      ? state
      : await transition(tx, state, 'release-verified');
  await recordPublication(tx, verified);
  await finishPublishedTaskResults(tx, {
    invocationId: verified.invocationId,
    publicKeyPem,
  });
  return { status: 'release-verified', receipt };
}

function receiptFile(tx: TransactionContext): string {
  return path.join(tx.root, 'receipt.json');
}

/** The gates, in the clean workspace, ending in `gates-passed` with the time they passed. */
async function passGates(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  workspace: string,
  logs: string,
): Promise<ReleaseTransactionState> {
  if (!stageIsPending(state, 'gates-passed')) return state;
  tx.environment.signal?.throwIfAborted();
  const running =
    state.state === 'candidate-sealed'
      ? await transition(tx, state, 'gates-running')
      : state;
  tx.environment.signal?.throwIfAborted();
  const gates = await runGates(tx, workspace, logs);
  tx.environment.signal?.throwIfAborted();
  /* The last moment the release can stop with nothing published. */
  const elapsedSeconds = tx.environment.elapsedSeconds();
  const overBudget = releaseBudgetRefusal(gates, elapsedSeconds);
  if (overBudget !== null || gates.budgetMode === null)
    throw new Error(overBudget ?? 'release-budget-unnamed');
  console.error(describeReleaseBudget(gates.budgetMode, elapsedSeconds));
  return await transition(tx, running, 'gates-passed', {
    verificationAt: new Date().toISOString(),
  });
}

/** The annotated tag, created once and recomputed on every resume to prove it still names the same bytes. */
async function tagRelease(
  tx: TransactionContext,
  state: ReleaseTransactionState,
): Promise<{ state: ReleaseTransactionState; tagObject: string }> {
  if (stageIsPending(state, 'tagged')) {
    const taskResultCompositionDigest = canonicalDigest(
      await candidateTaskResults(tx.profile),
    );
    const tagObject = await createExactAnnotatedTag(tx);
    return {
      state: await transition(tx, state, 'tagged', {
        tagObject,
        taskResultCompositionDigest,
      }),
      tagObject,
    };
  }
  const tagObject = state.tagObject;
  const verifiedTagObject = await createExactAnnotatedTag(tx);
  if (verifiedTagObject !== tagObject) {
    throw new Error('Durable tag evidence disagrees with the repository ref');
  }
  if (!tagObject) throw new Error('Tagged state has no tag object');
  return { state, tagObject };
}

/**
 * The release manifest at whatever point a previous run stopped: packed and staged
 * now, read back from the staging area, or read back from the published version and
 * checked against the digests the state recorded.
 */
async function stageOrigin(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  input: { workspace: string; logs: string; privateKeyPem: string; publicKeyPem: string },
): Promise<{ state: ReleaseTransactionState; manifest: ReleaseOriginManifest }> {
  if (stageIsPending(state, 'origin-staged')) {
    const manifest = await packAndStageOrigin(tx, {
      ...input,
      invocationId: state.invocationId,
    });
    return {
      state: await transition(tx, state, 'origin-staged', {
        suiteDigest: manifest.suiteDigest,
        releaseDigest: manifest.releaseDigest,
      }),
      manifest,
    };
  }
  if (state.state === 'origin-staged') {
    return { state, manifest: await readStagedManifest(tx, state.releaseDigest) };
  }
  return {
    state,
    manifest: await readPublishedManifest(tx, {
      publicKeyPem: input.publicKeyPem,
      releaseDigest: state.releaseDigest,
      suiteDigest: state.suiteDigest,
    }),
  };
}

async function publishVersion(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  manifest: ReleaseOriginManifest,
  publicKeyPem: string,
): Promise<ReleaseTransactionState> {
  if (!stageIsPending(state, 'version-published')) return state;
  tx.environment.signal?.throwIfAborted();
  await publishReleaseOriginVersion({
    originRoot: tx.profile.originRoot,
    stagedManifestPath: stagedManifestPath(tx, manifest.releaseDigest),
    publicKeyPem,
  });
  return await transition(tx, state, 'version-published');
}

type Promotion =
  | { status: 'fenced' }
  | {
      status: 'promoted';
      state: ReleaseTransactionState;
      channelStatementDigest: string;
      channelRevision: number;
    };

/** The channel statement for this receipt, or the verdict that another controller holds the channel. */
async function promote(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  input: {
    publicKeyPem: string;
    privateKeyPem: string;
    manifest: ReleaseOriginManifest;
    receiptDigest: string;
  },
): Promise<Promotion> {
  let { channelStatementDigest, channelRevision } = state;
  let current = state;
  if (stageIsPending(state, 'channel-promoted')) {
    tx.environment.signal?.throwIfAborted();
    const promoted = await promoteChannel(tx, input);
    if (promoted.status === 'fenced') return { status: 'fenced' };
    channelStatementDigest = promoted.statementDigest;
    channelRevision = promoted.revision;
    current = await transition(tx, state, 'channel-promoted', {
      receiptDigest: input.receiptDigest,
      channelStatementDigest,
      channelRevision,
    });
  }
  if (!channelStatementDigest || !channelRevision)
    throw new Error('Promoted state has no immutable channel evidence');
  return { status: 'promoted', state: current, channelStatementDigest, channelRevision };
}

async function verifyOrigin(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  input: {
    publicKeyPem: string;
    manifest: ReleaseOriginManifest;
    channelStatementDigest: string;
    receiptDigest: string;
  },
): Promise<ReleaseTransactionState> {
  if (!stageIsPending(state, 'origin-verified')) return state;
  await verifyOriginIndependently(tx, input);
  return await transition(tx, state, 'origin-verified');
}

async function issueReceipt(
  tx: TransactionContext,
  state: ReleaseTransactionState,
  input: {
    content: Awaited<ReturnType<typeof receiptContent>>;
    receiptDigest: string;
    channelStatementDigest: string;
    channelRevision: number;
    privateKeyPem: string;
  },
): Promise<{ receipt: ReleaseReceipt; state: ReleaseTransactionState }> {
  const receipt = signReceipt({ ...input, verifiedAt: new Date().toISOString() });
  await durableFiles.replace(`${JSON.stringify(receipt, null, 2)}\n`, receiptFile(tx));
  const verified =
    state.state === 'release-verified'
      ? state
      : await transition(tx, state, 'release-verified');
  return { receipt, state: verified };
}

/**
 * The transaction from its recorded state to a verified release, holding the fence.
 *
 * Every step is the work that produces one state, run only when the recorded state
 * has not passed it, so a transaction interrupted anywhere resumes at the first
 * unproduced state. The order is the contract: the gates run on the clean clone;
 * the workspace is verified once the gate code has finished and before the signing
 * key is read; the tag precedes the pack; the receipt digest precedes the channel
 * promotion because the statement carries it; and the independent read-back follows
 * the promotion.
 */
export interface TransactionOptions {
  /** Stop once the gates have passed; a later run resumes at the tag. */
  readonly stopAfterGates?: boolean;
}

export async function driveTransaction(
  tx: TransactionContext,
  publicKeyPem: string,
  options: TransactionOptions = {},
): Promise<ReleaseTransactionOutcome> {
  const { profile } = tx;
  tx.environment.signal?.throwIfAborted();
  let state = await loadOrCreateState(tx);
  const replayed = await replayVerifiedReceipt(tx, state, publicKeyPem);
  if (replayed) return replayed;
  tx.environment.signal?.throwIfAborted();
  const workspace = await ensureCandidateWorktree(tx);
  const logs = path.join(tx.root, 'logs');
  await mkdir(logs, { recursive: true });
  state = await passGates(tx, state, workspace, logs);
  tx.environment.signal?.throwIfAborted();
  /*
   * The gates ran code in this directory as the gate account. What is packed and
   * signed next is what this check has just accepted, and the signing key is not
   * read until it has.
   */
  await assertCandidateWorkspace(tx, workspace);
  if (options.stopAfterGates)
    return {
      status: 'gates-passed',
      version: profile.version,
      candidateSha: profile.candidateSha,
    };
  tx.environment.signal?.throwIfAborted();
  const privateKeyPem = await loadSigner(profile, publicKeyPem, tx.environment.ownerUid);
  tx.environment.signal?.throwIfAborted();
  const tagged = await tagRelease(tx, state);
  tx.environment.signal?.throwIfAborted();
  await syncAnnotatedTagToWorkspace(tx, workspace, tagged.tagObject);
  tx.environment.signal?.throwIfAborted();
  const staged = await stageOrigin(tx, tagged.state, {
    workspace,
    logs,
    privateKeyPem,
    publicKeyPem,
  });
  await assertFrozenTaskResultComposition(tx, staged.state.invocationId);
  tx.environment.signal?.throwIfAborted();
  state = await publishVersion(tx, staged.state, staged.manifest, publicKeyPem);
  const content = await receiptContent(tx, {
    state,
    tagObject: tagged.tagObject,
    manifest: staged.manifest,
    logs,
  });
  const receiptDigest = canonicalDigest(content);
  tx.environment.signal?.throwIfAborted();
  const promotion = await promote(tx, state, {
    publicKeyPem,
    privateKeyPem,
    manifest: staged.manifest,
    receiptDigest,
  });
  if (promotion.status === 'fenced') {
    await observeTerminal(tx, state, 'fenced');
    return { status: 'fenced', version: profile.version, channel: profile.channel };
  }
  state = await verifyOrigin(tx, promotion.state, {
    publicKeyPem,
    manifest: staged.manifest,
    channelStatementDigest: promotion.channelStatementDigest,
    receiptDigest,
  });
  const issued = await issueReceipt(tx, state, {
    content,
    receiptDigest,
    channelStatementDigest: promotion.channelStatementDigest,
    channelRevision: promotion.channelRevision,
    privateKeyPem,
  });
  await recordPublication(tx, issued.state);
  await finishPublishedTaskResults(tx, {
    invocationId: issued.state.invocationId,
    publicKeyPem,
  });
  return { status: 'release-verified', receipt: issued.receipt };
}
