import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  canonicalDigest,
  RELEASE_TRANSACTION_STAGES,
  writeFileExactMode,
} from '../../src/index.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { closeNodeAbandonedRuns } from '../src/node/release/abandoned-runs.ts';
import { readNodePublications } from '../src/node/release/publication-registry.ts';
import { appendPublicationEvent } from '../src/publication/observation.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();
const uid = process.getuid?.() ?? 0;

function sampleState(overrides: Record<string, unknown> = {}) {
  const invocationId =
    typeof overrides.invocationId === 'string' ? overrides.invocationId : randomUUID();
  const version = typeof overrides.version === 'string' ? overrides.version : '9.9.1';
  const candidateSha =
    typeof overrides.candidateSha === 'string' ? overrides.candidateSha : 'a'.repeat(40);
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
    ...overrides,
  };
}

async function createOwnerLayout() {
  const root = await tempRoot('devkit-dead-tx-');
  const stateRoot = path.join(root, 'release-transactions');
  const publicationRoot = path.join(root, 'publications');
  const nodeStateRoot = path.join(root, 'node-state');
  const ownerProfileFile = path.join(root, 'release-owner.json');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(publicationRoot, { recursive: true });
  await mkdir(nodeStateRoot, { recursive: true });
  await writeFileExactMode(
    ownerProfileFile,
    `${JSON.stringify({ schemaVersion: 2, stateRoot, channel: 'stable' }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return { root, stateRoot, publicationRoot, nodeStateRoot, ownerProfileFile };
}

async function seedAttempt(input: {
  stateRoot: string;
  publicationRoot: string;
  state: ReturnType<typeof sampleState>;
  publicationState?: 'running' | 'failed' | 'none';
  gateScope?: { unit: string; manager: 'system' | 'user' };
  controllerOutcome?: boolean;
}) {
  const dir = path.join(input.stateRoot, input.state.version);
  await mkdir(dir, { recursive: true });
  await writeFileExactMode(
    path.join(dir, 'state.json'),
    `${JSON.stringify(input.state, null, 2)}\n`,
    { mode: 0o640 },
  );
  if (input.gateScope) {
    await writeFileExactMode(
      path.join(dir, 'gate-scope.json'),
      `${JSON.stringify(input.gateScope)}\n`,
      { mode: 0o600 },
    );
  }
  if (input.controllerOutcome) {
    const outcomesDir = path.join(dir, 'controller-outcomes');
    await mkdir(outcomesDir, { recursive: true });
    await writeFileExactMode(
      path.join(outcomesDir, `${input.state.transitionDigest}.json`),
      `${JSON.stringify({
        schema: 'canonical-release-controller-outcome/v1',
        outcome: 'failed',
        occurredAt: '2026-11-22T02:00:00.000Z',
        state: input.state,
      })}\n`,
      { mode: 0o640 },
    );
  }
  const pubState = input.publicationState ?? 'running';
  if (pubState !== 'none') {
    await appendPublicationEvent({
      root: input.publicationRoot,
      run: {
        identity: {
          schemaVersion: 1,
          kind: 'publication',
          projectId: 'example-product',
          registry: 'internal-origin',
          packageName: 'example-suite',
        },
        invocationId: input.state.invocationId,
        sha: input.state.candidateSha,
        version: input.state.version,
        tag: `v${input.state.version}`,
        plannedStages: [...RELEASE_TRANSACTION_STAGES],
      },
      transition: {
        stage: String(input.state.state),
        state: pubState,
        transitionOrdinal: 2,
        occurredAt: input.state.updatedAt,
      },
    });
  }
  return dir;
}

const scopeShow =
  (stdout: string, exitCode = 0): StageCapture =>
  async () => ({ exitCode, stdout, stderr: '' });

const SCOPE_GONE = scopeShow(
  'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
  0,
);
const SCOPE_LIVE = scopeShow(
  'LoadState=loaded\nControlGroup=/devkit.slice/devkit-run-f20338d00161.scope\nActiveState=active\nSubState=running\n',
  0,
);
const SCOPE_UNREADABLE = scopeShow('', 1);

describe('reconciling dead canonical release transactions', () => {
  test('ignores live lock, live/unreadable scope, and dry-run mutations; closes and archives after SIGKILL', async () => {
    const layout = await createOwnerLayout();
    const state = sampleState({ version: '9.9.1' });
    const scope: { unit: string; manager: 'system' | 'user' } = {
      unit: 'devkit-run-f20338d00161.scope',
      manager: 'system',
    };
    const dir = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state,
      gateScope: scope,
    });
    const lockFile = path.join(dir, 'transaction.lock');
    const readyFile = path.join(layout.root, 'lock-ready');
    const fileFencePath = JSON.stringify(
      path.resolve(import.meta.dir, '../../src/file-fence.ts'),
    );

    const holder = spawnUnderTest(
      [
        process.execPath,
        '-e',
        `import { withFileFence } from ${fileFencePath};
         await withFileFence({
           lockFile: ${JSON.stringify(lockFile)},
           action: async () => {
             await Bun.write(${JSON.stringify(readyFile)}, 'locked');
             await new Promise(() => setInterval(() => {}, 1000));
           },
         });`,
      ],
      { cwd: layout.root, stdout: 'ignore', stderr: 'pipe' },
    );

    try {
      await until(
        () => Bun.file(readyFile).exists(),
        10_000,
        'fence holder acquired lock',
      );

      // 1. Live lock holder must never be closed or archived.
      const whileLocked = await closeNodeAbandonedRuns({
        sources: [],
        stateRoot: layout.nodeStateRoot,
        releaseOwnerProfileFile: layout.ownerProfileFile,
        publicationRoot: layout.publicationRoot,
        expectedOwnerUid: uid,
        captureScope: SCOPE_GONE,
      });
      expect(whileLocked.closedRuns).toBe(0);
      expect(whileLocked.releaseTransactions).toEqual([]);
      expect(await Bun.file(path.join(dir, 'state.json')).exists()).toBe(true);

      // 2. Hard kill (SIGKILL) releases transaction.lock without writing a terminal event.
      holder.kill('SIGKILL');
      await collectProcess(holder);
    } finally {
      await stopProcessGroup(holder);
    }

    // 3. Live scope protects the attempt even after lock release.
    const whileScopeLive = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      captureScope: SCOPE_LIVE,
    });
    expect(whileScopeLive.closedRuns).toBe(0);
    expect(await Bun.file(path.join(dir, 'state.json')).exists()).toBe(true);

    // 4. Unreadable scope fails closed.
    const whileScopeUnreadable = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      captureScope: SCOPE_UNREADABLE,
    });
    expect(whileScopeUnreadable.closedRuns).toBe(0);

    // 5. Dry-run reports the candidate without mutating disk or publication journal.
    const dry = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      dryRun: true,
      captureScope: SCOPE_GONE,
    });
    expect(dry.closedRuns).toBe(1);
    expect(dry.releaseTransactions?.[0]).toMatchObject({
      version: '9.9.1',
      invocationId: state.invocationId,
      stage: 'gates-running',
      published: false,
      archivedAt: null,
    });
    const beforePage = await readPublicationRuns({ root: layout.publicationRoot });
    expect(beforePage.status === 'ok' && beforePage.runs[0]?.state).toBe('running');

    // 6. Real reconcile publishes terminal `failed`, updates node publications and archives dir.
    const fixedNow = new Date('2026-11-23T08:00:00.000Z');
    const reconciled = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      now: () => fixedNow,
      captureScope: SCOPE_GONE,
    });
    expect(reconciled.closedRuns).toBe(1);
    const closed = reconciled.releaseTransactions?.[0];
    expect(closed).toMatchObject({
      version: '9.9.1',
      invocationId: state.invocationId,
      candidateSha: state.candidateSha,
      stage: 'gates-running',
      published: true,
    });
    expect(closed?.archivedAt).toContain('abandoned-9.9.1-aaaaaaaa-');
    expect(await Bun.file(path.join(dir, 'state.json')).exists()).toBe(false);
    expect(
      await Bun.file(path.join(closed?.archivedAt ?? '', 'state.json')).exists(),
    ).toBe(true);

    const afterPage = await readPublicationRuns({ root: layout.publicationRoot });
    expect(afterPage.status).toBe('ok');
    if (afterPage.status === 'ok') {
      const run = afterPage.runs.find((one) => one.invocationId === state.invocationId);
      expect(run?.state).toBe('failed');
      expect(run?.stages.at(-1)?.detail).toContain('devkit-run-f20338d00161.scope gone');
    }
    const registry = await readNodePublications(layout.nodeStateRoot);
    expect(registry.publications[0]).toMatchObject({
      version: '9.9.1',
      verified: false,
      boundary: 'gates-running',
    });

    // 7. Second pass is an idempotent no-op.
    const repeat = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      captureScope: SCOPE_GONE,
    });
    expect(repeat.closedRuns).toBe(0);
    expect(repeat.releaseTransactions).toEqual([]);
  }, 20_000);

  test('protects gates-passed, tagged attempts, already-terminal runs, evidenceRoot with controller-outcomes, and dry-run lock absence', async () => {
    const layout = await createOwnerLayout();
    const gatesPassed = sampleState({ version: '9.9.2', state: 'gates-passed' });
    const tagged = sampleState({
      version: '9.9.3',
      state: 'tagged',
      tagObject: 'b'.repeat(40),
    });
    const alreadyFailed = sampleState({ version: '9.9.4', state: 'gates-running' });
    const withOutcome = sampleState({ version: '9.9.5', state: 'gates-running' });
    const candidateSealed = sampleState({ version: '9.9.6', state: 'candidate-sealed' });

    const dirPassed = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state: gatesPassed,
    });
    const dirTagged = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state: tagged,
    });
    const dirAlreadyFailed = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state: alreadyFailed,
      publicationState: 'failed',
    });
    const dirWithOutcome = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state: withOutcome,
      controllerOutcome: true,
    });
    const dirSealed = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state: candidateSealed,
    });

    // Dry-run must not create transaction.lock when absent.
    const dry = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      dryRun: true,
    });
    expect(dry.releaseTransactions?.map((one) => one.version)).toEqual([
      '9.9.5',
      '9.9.6',
    ]);
    expect(await Bun.file(path.join(dirSealed, 'transaction.lock')).exists()).toBe(false);

    // Real reconcile:
    // - 9.9.2 (gates-passed), 9.9.3 (tagged), 9.9.4 (already failed in journal) untouched;
    // - 9.9.5 (controller-outcomes present) publishes failed to journal, keeps directory as evidenceRoot;
    // - 9.9.6 (candidate-sealed without controller-outcomes) publishes failed and archives directory.
    const applied = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
    });
    expect(applied.releaseTransactions?.map((one) => one.version)).toEqual([
      '9.9.5',
      '9.9.6',
    ]);
    const entryOutcome = applied.releaseTransactions?.find(
      (one) => one.version === '9.9.5',
    );
    const entrySealed = applied.releaseTransactions?.find(
      (one) => one.version === '9.9.6',
    );
    expect(entryOutcome?.published).toBe(true);
    expect(entryOutcome?.archivedAt).toBeNull();
    expect(entrySealed?.published).toBe(true);
    expect(entrySealed?.archivedAt).toContain('abandoned-9.9.6-aaaaaaaa-');

    expect(await Bun.file(path.join(dirPassed, 'state.json')).exists()).toBe(true);
    expect(await Bun.file(path.join(dirTagged, 'state.json')).exists()).toBe(true);
    expect(await Bun.file(path.join(dirAlreadyFailed, 'state.json')).exists()).toBe(true);
    expect(await Bun.file(path.join(dirWithOutcome, 'state.json')).exists()).toBe(true);
    expect(await Bun.file(path.join(dirSealed, 'state.json')).exists()).toBe(false);
    expect(
      JSON.parse(await readFile(path.join(dirPassed, 'state.json'), 'utf8')).state,
    ).toBe('gates-passed');
  });

  test('fails closed on corrupt gate-scope.json and stays a no-op when owner profile is absent', async () => {
    const layout = await createOwnerLayout();
    const state = sampleState({ version: '9.9.7' });
    const dir = await seedAttempt({
      stateRoot: layout.stateRoot,
      publicationRoot: layout.publicationRoot,
      state,
    });
    await writeFile(path.join(dir, 'gate-scope.json'), '{not-json');

    const withCorruptScope = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: layout.ownerProfileFile,
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
      captureScope: SCOPE_GONE,
    });
    expect(withCorruptScope.closedRuns).toBe(0);
    expect(await Bun.file(path.join(dir, 'state.json')).exists()).toBe(true);

    const absentProfile = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: layout.nodeStateRoot,
      releaseOwnerProfileFile: path.join(layout.root, 'absent-owner.json'),
      publicationRoot: layout.publicationRoot,
      expectedOwnerUid: uid,
    });
    expect(absentProfile.closedRuns).toBe(0);
    expect(absentProfile.releaseTransactions).toEqual([]);
  });
});
