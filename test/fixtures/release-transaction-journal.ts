import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalDigest,
  RELEASE_TRANSACTION_STAGES,
  ReleaseReceiptContentSchema,
  ReleaseReceiptSchema,
  writeFileExactMode,
} from 'stitchdevkit';
import {
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
} from '../../scripts/release-transaction/contract.ts';
import {
  loadOrCreateReleaseState,
  type ReleaseJournalIdentity,
  transitionReleaseState,
} from '../../scripts/release-transaction/journal.ts';
import { createCanonicalReleaseObservationStore } from '../../scripts/release-transaction/observation.ts';

export const uid = process.getuid?.() ?? 0;

export function identity(root: string, version = '0.17.19'): ReleaseJournalIdentity {
  return {
    root: path.join(root, version),
    version,
    candidateSha: 'a'.repeat(40),
    intentDigest: canonicalDigest({ version }),
    sealedAt: '2026-08-23T12:00:00.000Z',
    expectedUid: uid,
  };
}

export function receipt(
  state: ReleaseTransactionState,
  schemaVersion: 1 | 2,
  log: string,
) {
  const logDigest = createHash('sha256').update(log).digest('hex');
  const shared = {
    invocationId: state.invocationId,
    version: state.version,
    candidateSha: state.candidateSha,
    tag: `v${state.version}`,
    tagObject: 'b'.repeat(40),
    suiteDigest: 'c'.repeat(64),
    releaseDigest: 'd'.repeat(64),
    channel: 'stable',
    plannedStages: RELEASE_TRANSACTION_STAGES,
    gates: ['bun install --frozen-lockfile', 'bun run gates', 'bun run release:smoke'],
    sealedAt: state.sealedAt,
    attestationCreatedAt: '2026-08-23T12:01:00.000Z',
  };
  const content = ReleaseReceiptContentSchema.parse(
    schemaVersion === 1
      ? { schemaVersion, ...shared }
      : {
          schemaVersion,
          ...shared,
          gateEvidence: [
            {
              command: 'bun install --frozen-lockfile',
              logDigest,
              bytes: Buffer.byteLength(log),
            },
            { command: 'bun run gates', logDigest: 'e'.repeat(64), bytes: 1 },
            {
              command: 'bun run release:smoke',
              logDigest: 'f'.repeat(64),
              bytes: 1,
            },
          ],
        },
  );
  const receiptDigest = canonicalDigest(content);
  return ReleaseReceiptSchema.parse({
    ...content,
    receiptDigest,
    channelStatementDigest: '1'.repeat(64),
    channelRevision: 2,
    verifiedAt: '2026-08-23T12:02:00.000Z',
    signature: Buffer.alloc(64).toString('base64'),
  });
}

export async function terminalFixture(root: string, schemaVersion: 1 | 2) {
  const journalIdentity = identity(root, schemaVersion === 1 ? '0.17.17' : '0.17.18');
  let state = await loadOrCreateReleaseState(journalIdentity);
  for (const stage of RELEASE_TRANSACTION_STAGES.slice(1)) {
    const patch =
      stage === 'origin-staged'
        ? { suiteDigest: 'c'.repeat(64), releaseDigest: 'd'.repeat(64) }
        : stage === 'channel-promoted'
          ? {
              receiptDigest: '0'.repeat(64),
              channelStatementDigest: '1'.repeat(64),
              channelRevision: 2,
            }
          : {};
    state = await transitionReleaseState(journalIdentity, state, stage, patch);
  }
  const log = 'first line\nsecond line\nthird line\n';
  const value = receipt(state, schemaVersion, log);
  state = ReleaseTransactionStateSchema.parse({
    ...state,
    receiptDigest: value.receiptDigest,
  });
  await writeFileExactMode(
    path.join(journalIdentity.root, 'state.json'),
    `${JSON.stringify(state, null, 2)}\n`,
    { mode: 0o600 },
  );
  await writeFileExactMode(
    path.join(journalIdentity.root, 'receipt.json'),
    `${JSON.stringify(value, null, 2)}\n`,
    { mode: 0o600 },
  );
  await mkdir(path.join(journalIdentity.root, 'logs'), { recursive: true });
  await writeFileExactMode(path.join(journalIdentity.root, 'logs', '1.log'), log, {
    mode: 0o600,
  });
  await rm(path.join(root, 'observation'), { recursive: true, force: true });
  const store = createCanonicalReleaseObservationStore({
    stateRoot: root,
    expectedUid: uid,
  });
  await store.appendState(state);
  const slice = await store.read({ limit: 100 });
  if (slice.status !== 'ok') throw new Error(`fixture read failed: ${slice.status}`);
  const event = slice.events.find(
    (candidate) =>
      candidate.invocationId === state.invocationId && candidate.receiptReference,
  );
  if (!event) throw new Error('fixture terminal event missing');
  return { state, value, log, store, event };
}
