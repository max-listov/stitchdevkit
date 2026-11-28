import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  canonicalDigest,
  RELEASE_TRANSACTION_STAGES,
  writeFileExactMode,
} from '../../src/index.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { closeNodeAbandonedRuns } from '../src/node/release/abandoned-runs.ts';
import { appendPublicationEvent } from '../src/publication/observation.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import { observeRunEnvelopeScope } from '../src/run/envelope-stop.ts';

const tempRoot = temporaryRoots();
const uid = process.getuid?.() ?? 0;

function sampleState(overrides: Record<string, unknown> = {}) {
  const invocationId =
    typeof overrides.invocationId === 'string' ? overrides.invocationId : randomUUID();
  const version = typeof overrides.version === 'string' ? overrides.version : '9.9.10';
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

async function appendSampleRun(input: {
  publicationRoot: string;
  invocationId: string;
  version: string;
  sha: string;
  state: 'running' | 'failed' | 'verified';
  stage?: string;
  detail?: string;
  transitionKey?: string;
}) {
  await appendPublicationEvent({
    root: input.publicationRoot,
    run: {
      identity: IDENTITY,
      invocationId: input.invocationId,
      sha: input.sha,
      version: input.version,
      tag: `v${input.version}`,
      plannedStages: [...RELEASE_TRANSACTION_STAGES],
    },
    transition: {
      stage: input.stage ?? 'gates-running',
      state: input.state,
      transitionOrdinal: 2,
      occurredAt: '2026-11-22T01:48:22.502Z',
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.transitionKey ? { transitionKey: input.transitionKey } : {}),
    },
  });
}

describe('observeRunEnvelopeScope read-only classification', () => {
  const show =
    (stdout: string, exitCode = 0): StageCapture =>
    async () => ({ exitCode, stdout, stderr: '' });

  test('classifies gone, live and unreadable states fail-closed', async () => {
    const unit = 'devkit-run-f20338d00161.scope';
    expect(
      await observeRunEnvelopeScope({
        unit,
        manager: 'system',
        capture: show(
          'LoadState=loaded\nControlGroup=\nActiveState=failed\nSubState=failed\n',
        ),
      }),
    ).toBe('gone');
    expect(
      await observeRunEnvelopeScope({
        unit,
        manager: 'system',
        capture: show(
          'LoadState=loaded\nControlGroup=/devkit.slice/devkit-run-f20338d00161.scope\nActiveState=failed\nSubState=failed\n',
        ),
      }),
    ).toBe('live');
    expect(
      await observeRunEnvelopeScope({
        unit,
        manager: 'system',
        capture: show(
          'LoadState=loaded\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
        ),
      }),
    ).toBe('gone');
    expect(
      await observeRunEnvelopeScope({
        unit,
        manager: 'system',
        capture: show(
          'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
          4,
        ),
      }),
    ).toBe('gone');
    expect(
      await observeRunEnvelopeScope({
        unit,
        manager: 'system',
        capture: async () => {
          throw new Error('systemctl unavailable');
        },
      }),
    ).toBe('unreadable');
    expect(
      await observeRunEnvelopeScope({
        unit: 'not-a-valid-scope',
        manager: 'system',
        capture: show(
          'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
        ),
      }),
    ).toBe('unreadable');
    expect(
      await observeRunEnvelopeScope({
        unit,
        manager: 'system',
        capture: show('LoadState=loaded\nActiveState=inactive\n'),
      }),
    ).toBe('unreadable');
  });
});

describe('reconcile edge cases: deployment isolation, pagination, TOCTOU, corrupt controller-outcomes', () => {
  test('unreadable or corrupt release-owner.json never blocks deployment abandoned-run sweep', async () => {
    const root = await tempRoot('devkit-owner-isolated-');
    const runtimeRoot = path.join(root, 'runtime');
    const attemptsRoot = path.join(runtimeRoot, 'state', 'runtime', 'attempts');
    await mkdir(attemptsRoot, { recursive: true });
    const attemptId = randomUUID();
    const sha = 'd'.repeat(40);
    const observation: {
      schemaVersion: 1;
      projectId: string;
      deploymentId: string;
      environment: string;
    } = {
      schemaVersion: 1,
      projectId: 'example-app',
      deploymentId: 'primary',
      environment: 'production',
    };
    const attempt = ReleaseAttemptSchema.parse({
      schemaVersion: 2,
      attemptId,
      invocationId: randomUUID(),
      observation,
      command: 'deploy',
      sha,
      previousSha: null,
      currentSha: null,
      status: 'running',
      stage: 'build',
      startedAt: '2026-11-22T01:00:00.000Z',
      finishedAt: null,
      transitionAt: '2026-11-22T01:01:00.000Z',
      transitionOrdinal: 2,
      failureCount: 0,
      failureKind: null,
      recovery: 'not-needed',
      candidateDigest: null,
      candidateReused: false,
      database: {
        mode: 'skipped-no-impact',
        stageEntered: false,
        pendingDetected: false,
        pendingFingerprint: null,
        migrationsApplied: false,
        seedExecuted: false,
        mutationPossible: false,
      },
      plan: null,
      gateEvidence: null,
      processActivation: null,
      stages: [],
      cleanup: null,
      freshVerification: null,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      slowestCommands: [],
      gateCaches: [],
      buildCaches: [],
    });
    await writeFile(
      path.join(attemptsRoot, `${sha}-${attemptId}.json`),
      `${JSON.stringify(attempt)}\n`,
    );
    const corruptProfile = path.join(root, 'corrupt-owner.json');
    await writeFileExactMode(corruptProfile, '{not-json', { mode: 0o600 });

    const sourceEntry: NonNullable<
      Parameters<typeof closeNodeAbandonedRuns>[0]['sources']
    >[number] = {
      identity: observation,
      runtimeRoot,
      membership: 'catalog',
      accepted: true,
      active: true,
      ownerCursor: null,
    };
    const withCorrupt = await closeNodeAbandonedRuns({
      sources: [sourceEntry],
      releaseOwnerProfileFile: corruptProfile,
      expectedOwnerUid: uid,
      dryRun: true,
    });
    expect(withCorrupt.closedRuns).toBe(1);
    expect(withCorrupt.deployments[0]?.closed).toHaveLength(1);
    expect(withCorrupt.releaseTransactions).toEqual([]);

    const withWrongUid = await closeNodeAbandonedRuns({
      sources: [sourceEntry],
      releaseOwnerProfileFile: corruptProfile,
      expectedOwnerUid: uid + 1,
      dryRun: false,
    });
    expect(withWrongUid.closedRuns).toBe(1);
    expect(withWrongUid.deployments[0]?.closed[0]?.attemptId).toBe(attemptId);
    expect(withWrongUid.releaseTransactions).toEqual([]);
  });

  test('paginates publicationRoot past 500 records, defends against TOCTOU terminal writes and fails closed on corrupt controller-outcomes', async () => {
    const root = await tempRoot('devkit-dead-tx-edge-');
    const stateRoot = path.join(root, 'release-transactions');
    const publicationRoot = path.join(root, 'publications');
    const nodeStateRoot = path.join(root, 'node-state');
    const ownerProfileFile = path.join(root, 'release-owner.json');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(publicationRoot, { recursive: true });
    await mkdir(nodeStateRoot, { recursive: true });
    await writeFileExactMode(
      ownerProfileFile,
      `${JSON.stringify({ schemaVersion: 2, stateRoot, channel: 'stable' })}\n`,
      { mode: 0o600 },
    );

    const closedOnPage2 = sampleState({ version: '9.10.1' });
    const openOnPage2 = sampleState({ version: '9.10.2' });
    const toctouRace = sampleState({ version: '9.10.3' });
    const corruptOutcome = sampleState({ version: '9.10.4' });

    for (const one of [closedOnPage2, openOnPage2, toctouRace, corruptOutcome]) {
      const dir = path.join(stateRoot, one.version);
      await mkdir(dir, { recursive: true });
      await writeFileExactMode(path.join(dir, 'state.json'), `${JSON.stringify(one)}\n`, {
        mode: 0o640,
      });
    }
    await writeFileExactMode(
      path.join(stateRoot, toctouRace.version, 'gate-scope.json'),
      `${JSON.stringify({ unit: 'devkit-run-f20338d00161.scope', manager: 'system' })}\n`,
      { mode: 0o600 },
    );
    await mkdir(path.join(stateRoot, corruptOutcome.version, 'controller-outcomes'), {
      recursive: true,
    });
    await writeFileExactMode(
      path.join(stateRoot, corruptOutcome.version, 'controller-outcomes', 'broken.json'),
      '{corrupt',
      { mode: 0o640 },
    );

    // Put `closedOnPage2` running event on page 1, followed by 505 filler records so page 2 starts past 500.
    await appendSampleRun({
      publicationRoot,
      invocationId: closedOnPage2.invocationId,
      version: closedOnPage2.version,
      sha: closedOnPage2.candidateSha,
      state: 'running',
    });
    for (let i = 0; i < 505; i += 1) {
      await appendSampleRun({
        publicationRoot,
        invocationId: randomUUID(),
        version: `0.0.${i + 1}`,
        sha: 'c'.repeat(40),
        state: 'verified',
        stage: 'release-verified',
      });
    }
    // Page 2: terminal `failed` for `closedOnPage2`, plus `running` for the other three.
    await appendSampleRun({
      publicationRoot,
      invocationId: closedOnPage2.invocationId,
      version: closedOnPage2.version,
      sha: closedOnPage2.candidateSha,
      state: 'failed',
      detail: 'real gate failure',
    });
    for (const one of [openOnPage2, toctouRace, corruptOutcome]) {
      await appendSampleRun({
        publicationRoot,
        invocationId: one.invocationId,
        version: one.version,
        sha: one.candidateSha,
        state: 'running',
      });
    }

    // Simulate TOCTOU: right while checking `toctouRace`'s scope inside transaction.lock,
    // the real controller finishes writing its own `failed` event to publicationRoot.
    const captureScope: StageCapture = async () => {
      await appendSampleRun({
        publicationRoot,
        invocationId: toctouRace.invocationId,
        version: toctouRace.version,
        sha: toctouRace.candidateSha,
        state: 'failed',
        detail: 'controller wrote real failure just before lock',
        transitionKey: 'real-failure',
      });
      return {
        exitCode: 0,
        stdout:
          'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
        stderr: '',
      };
    };

    const result = await closeNodeAbandonedRuns({
      sources: [],
      stateRoot: nodeStateRoot,
      releaseOwnerProfileFile: ownerProfileFile,
      publicationRoot,
      expectedOwnerUid: uid,
      captureScope,
    });
    // Only `openOnPage2` should be closed and archived!
    expect(result.releaseTransactions?.map((one) => one.version)).toEqual(['9.10.2']);
    expect(
      await Bun.file(path.join(stateRoot, closedOnPage2.version, 'state.json')).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(stateRoot, toctouRace.version, 'state.json')).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(stateRoot, corruptOutcome.version, 'state.json')).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(stateRoot, openOnPage2.version, 'state.json')).exists(),
    ).toBe(false);

    // Verify `toctouRace` preserved its real failure detail without a duplicate reconciled event.
    let cursor: string | null = null;
    let toctouDetail: string | undefined;
    for (;;) {
      const page = await readPublicationRuns({
        root: publicationRoot,
        cursor,
        limit: 500,
      });
      if (page.status !== 'ok') throw new Error(`unexpected status ${page.status}`);
      const match = page.runs.find((one) => one.invocationId === toctouRace.invocationId);
      if (match) toctouDetail = match.stages.at(-1)?.detail;
      if (page.complete || page.recordsRead === 0) break;
      cursor = page.nextCursor;
    }
    expect(toctouDetail).toBe('controller wrote real failure just before lock');
  }, 25_000);
});
