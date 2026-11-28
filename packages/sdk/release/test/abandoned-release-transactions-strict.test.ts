import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  canonicalDigest,
  RELEASE_TRANSACTION_STAGES,
  withFileFence,
  writeFileExactMode,
} from '../../src/index.ts';
import { kernelFlock } from '../../src/kernel-flock.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { closeNodeAbandonedRuns } from '../src/node/release/abandoned-runs.ts';
import { appendPublicationEvent } from '../src/publication/observation.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();
const uid = process.getuid?.() ?? 0;

const IDENTITY: {
  schemaVersion: 1;
  kind: 'publication';
  projectId: string;
  registry: string;
  packageName: string;
} = {
  schemaVersion: 1,
  kind: 'publication',
  projectId: 'example-product',
  registry: 'internal-origin',
  packageName: 'example-suite',
};

function sampleState(version: string) {
  const invocationId = randomUUID();
  const candidateSha = 'a'.repeat(40);
  return {
    schemaVersion: 1,
    invocationId,
    version,
    candidateSha,
    intentDigest: '0'.repeat(64),
    state: 'gates-running',
    plannedStages: RELEASE_TRANSACTION_STAGES,
    sealedAt: '2026-11-22T01:48:12.247Z',
    updatedAt: '2026-11-22T01:48:22.502Z',
    tagObject: null,
    suiteDigest: null,
    releaseDigest: null,
    receiptDigest: null,
    channelStatementDigest: null,
    channelRevision: null,
    verificationAt: null,
    transitionRevision: 2,
    transitionDigest: canonicalDigest({ invocationId, version, stage: 'gates-running' }),
    previousTransitionDigest: canonicalDigest({ invocationId, version, stage: 'sealed' }),
  };
}

async function seedCandidateLayout(version: string) {
  const root = await tempRoot('devkit-dead-tx-strict-');
  const stateRoot = path.join(root, 'release-transactions');
  const publicationRoot = path.join(root, 'publications');
  const nodeStateRoot = path.join(root, 'node-state');
  const ownerProfileFile = path.join(root, 'release-owner.json');
  const dir = path.join(stateRoot, version);
  const state = sampleState(version);
  await mkdir(dir, { recursive: true });
  await mkdir(publicationRoot, { recursive: true });
  await mkdir(nodeStateRoot, { recursive: true });
  await writeFileExactMode(
    ownerProfileFile,
    `${JSON.stringify({ schemaVersion: 2, stateRoot, channel: 'stable' })}\n`,
    { mode: 0o600 },
  );
  await writeFileExactMode(path.join(dir, 'state.json'), `${JSON.stringify(state)}\n`, {
    mode: 0o640,
  });
  await appendPublicationEvent({
    root: publicationRoot,
    run: {
      identity: IDENTITY,
      invocationId: state.invocationId,
      sha: state.candidateSha,
      version: state.version,
      tag: `v${state.version}`,
      plannedStages: [...RELEASE_TRANSACTION_STAGES],
    },
    transition: {
      stage: 'gates-running',
      state: 'running',
      transitionOrdinal: 2,
      occurredAt: state.updatedAt,
    },
  });
  return {
    root,
    stateRoot,
    publicationRoot,
    nodeStateRoot,
    ownerProfileFile,
    dir,
    state,
  };
}

describe('strict publication journal reading and dry-run lock discipline', () => {
  test('fails closed and skips closing when publication journal contains a release.publication/v2 event', async () => {
    const layout = await seedCandidateLayout('9.11.1');
    await appendObservationEvent(layout.publicationRoot, {
      eventId: `future-v2-${layout.state.invocationId}`,
      eventType: 'release.publication/v2',
      occurredAt: '2026-11-22T01:50:00.000Z',
      observation: IDENTITY,
      invocationId: layout.state.invocationId,
      attemptId: null,
      sha: layout.state.candidateSha,
      payload: {
        version: layout.state.version,
        state: 'verified',
        stage: 'release-verified',
      },
    });

    const outcome = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
    });

    expect(outcome.closedRuns).toBe(0);
    expect(outcome.releaseTransactions).toEqual([]);
    /* A dead attempt waits and none was judged: the answer says why, not only standard error. */
    expect(outcome.releaseTransactionsNotExamined).toContain('publication journal');
    expect(await Bun.file(path.join(layout.dir, 'state.json')).exists()).toBe(true);
    const nonStrict = await readPublicationRuns({ root: layout.publicationRoot });
    expect(nonStrict.status).toBe('ok');
    if (nonStrict.status === 'ok') {
      expect(
        nonStrict.runs.find((one) => one.invocationId === layout.state.invocationId)
          ?.state,
      ).toBe('running');
    }
  });

  test('fails closed and skips closing when publication journal contains a release.publication/v1 event with unknown fields', async () => {
    const layout = await seedCandidateLayout('9.11.2');
    await appendObservationEvent(layout.publicationRoot, {
      eventId: `unknown-field-v1-${layout.state.invocationId}`,
      eventType: 'release.publication/v1',
      occurredAt: '2026-11-22T01:51:00.000Z',
      observation: IDENTITY,
      invocationId: layout.state.invocationId,
      attemptId: null,
      sha: layout.state.candidateSha,
      payload: {
        version: layout.state.version,
        state: 'verified',
        unknownFutureField: true,
      },
    });

    const outcome = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
    });

    expect(outcome.closedRuns).toBe(0);
    expect(outcome.releaseTransactions).toEqual([]);
    expect(await Bun.file(path.join(layout.dir, 'state.json')).exists()).toBe(true);
  });

  test('dryRun probes transaction.lock without holding flock across systemctl show, while still skipping live locks', async () => {
    const layout = await seedCandidateLayout('9.11.3');
    const lockFile = path.join(layout.dir, 'transaction.lock');
    await writeFileExactMode(
      path.join(layout.dir, 'gate-scope.json'),
      `${JSON.stringify({ unit: 'devkit-run-f20338d00161.scope', manager: 'system' })}\n`,
      { mode: 0o600 },
    );
    /* Create an unheld transaction.lock (as left behind after a controller crash). */
    await writeFileExactMode(lockFile, '', { mode: 0o640 });

    let acquiredDuringScopeCheck = false;
    const captureDuringDryRun: StageCapture = async () => {
      const fence = await withFileFence({
        lockFile,
        action: async () => 'free-during-systemctl',
      });
      acquiredDuringScopeCheck = fence.acquired;
      return {
        exitCode: 0,
        stdout:
          'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
        stderr: '',
      };
    };

    const dry = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      dryRun: true,
      captureScope: captureDuringDryRun,
    });
    expect(acquiredDuringScopeCheck).toBe(true);
    expect(dry.closedRuns).toBe(1);
    expect(dry.releaseTransactions?.[0]?.published).toBe(false);
    expect(dry.releaseTransactionsNotExamined).toBeUndefined();

    /* A dry run asks, it does not claim: another reader asking at the same time excludes neither. */
    const flock = await kernelFlock();
    const reader = await open(lockFile, constants.O_RDONLY);
    try {
      expect(flock.tryLock(reader.fd, 'shared')).toBe(true);
      const besideAReader = await closeNodeAbandonedRuns({
        sources: [],
        stateRoot: layout.nodeStateRoot,
        releaseOwnerProfileFile: layout.ownerProfileFile,
        publicationRoot: layout.publicationRoot,
        expectedOwnerUid: uid,
        dryRun: true,
        captureScope: captureDuringDryRun,
      });
      expect(besideAReader.closedRuns).toBe(1);
    } finally {
      await reader.close();
    }

    /* Negative control: when another holder owns transaction.lock, dryRun skips without querying systemctl. */
    let queriedWhileLocked = false;
    await withFileFence({
      lockFile,
      action: async () => {
        const whileLocked = await closeNodeAbandonedRuns({
          sources: [],
          stateRoot: layout.nodeStateRoot,
          releaseOwnerProfileFile: layout.ownerProfileFile,
          publicationRoot: layout.publicationRoot,
          expectedOwnerUid: uid,
          dryRun: true,
          captureScope: async () => {
            queriedWhileLocked = true;
            return {
              exitCode: 0,
              stdout:
                'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
              stderr: '',
            };
          },
        });
        expect(whileLocked.closedRuns).toBe(0);
        expect(whileLocked.releaseTransactions).toEqual([]);
      },
    });
    expect(queriedWhileLocked).toBe(false);
  });
});
