import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from '../src/engine/attempt.ts';
import {
  type ReleaseAttempt,
  ReleaseAttemptSchema,
} from '../src/engine/outcome-schema.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import {
  createNodeReleaseLiveLogReader,
  readLiveLogTakingIn,
} from '../src/node/release/live-log-read.ts';
import { callResidentNodeRead } from '../src/node/resident/node-read-client.ts';
import { installedNodeReadHandlers } from '../src/node/resident/node-read-handlers.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { readResidentNodeFrame } from '../src/node/resident/node-read-transport.ts';
import { PublicationRunsPageSchema } from '../src/publication/observation-contract.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import { preparePublicationRead } from '../src/publication/runs-head.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import { runPublicationRunsRead } from '../src/publication/runs-read-cli.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import { NodeReleaseLiveLogReadResultSchema } from '../src/release/live-log-contract.ts';
import { attemptLogFileName } from '../src/release/log-artifact-contract.ts';

const tempRoot = temporaryRoots();

const OBSERVATION: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'live-resident-fixture',
  deploymentId: 'primary',
  environment: 'production',
};

function makeAttempt(status: 'running' | 'verified' = 'running') {
  const now = '2026-11-20T10:00:00.000Z';
  const attemptId = randomUUID();
  const invocationId = randomUUID();
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId,
    invocationId,
    observation: OBSERVATION,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: status === 'verified' ? 'a'.repeat(40) : null,
    status,
    stage: status === 'verified' ? 'cleanup' : 'build',
    startedAt: now,
    finishedAt: status === 'verified' ? '2026-11-20T10:01:00.000Z' : null,
    transitionAt: now,
    transitionOrdinal: 1,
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
}

function stageLogLine(text: string): string {
  return `${JSON.stringify({
    timestamp: '2026-11-20T10:00:01.000Z',
    type: 'output',
    stage: 'build',
    text,
    hidden: false,
    stream: 'stdout',
  })}\n`;
}

async function recordAttemptInRuntime(
  runtimeRoot: string,
  attempt: ReturnType<typeof makeAttempt>,
  logText?: string,
) {
  const attemptsRoot = path.join(runtimeRoot, 'state/runtime/attempts');
  const invocationsRoot = path.join(runtimeRoot, 'state/runtime/invocations');
  await mkdir(attemptsRoot, { recursive: true });
  await mkdir(invocationsRoot, { recursive: true });
  const stem = `${attempt.sha}-${attempt.attemptId}`;
  await writeReleaseAttempt(
    {
      latest: path.join(runtimeRoot, 'state/last-release-attempt.json'),
      archive: path.join(attemptsRoot, `${stem}.json`),
    },
    attempt,
  );
  await writeReleaseInvocationPointer(
    path.join(invocationsRoot, `${attempt.invocationId}.json`),
    attempt,
  );
  const logPath = path.join(
    attemptsRoot,
    attemptLogFileName(attempt.sha, attempt.attemptId),
  );
  if (logText !== undefined) {
    await writeFile(logPath, logText, 'utf8');
  }
  const event = projectLifecycleEventFromAttempt(attempt);
  if (!event?.payload.liveLogReference) {
    throw new Error('Expected liveLogReference on lifecycle event');
  }
  await appendObservationEvent(runtimeRoot, event);
  return {
    reference: event.payload.liveLogReference,
    logPath,
    archivePath: path.join(attemptsRoot, `${stem}.json`),
  };
}

async function createResidentFixture() {
  const root = await tempRoot.forSockets('devkit-live-resident-');
  const runtimeRoot = path.join(root, 'runtime');
  const appsStateRoot = path.join(root, 'state/apps');
  const observationStateRoot = path.join(root, 'state/node-release-observation');
  const profileFile = path.join(root, 'profile.json');
  const catalogFile = path.join(appsStateRoot, 'catalog.json');
  await mkdir(appsStateRoot, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });

  const attempt1 = makeAttempt('running');
  const first = await recordAttemptInRuntime(
    runtimeRoot,
    attempt1,
    stageLogLine('hello-from-live-build'),
  );

  await writeFile(
    catalogFile,
    JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: OBSERVATION,
            runtimeRoot,
            targets: [],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-11-20T10:00:00.000Z',
          },
        ],
      }),
    ),
  );
  await writeFile(
    profileFile,
    JSON.stringify(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-live-test',
        environment: 'development',
        stateRoot: appsStateRoot,
      }),
    ),
  );

  return {
    root,
    runtimeRoot,
    appsStateRoot,
    observationStateRoot,
    profileFile,
    catalogFile,
    attempt1,
    first,
  };
}

describe('unary node-release-live-log-read on RESIDENT_SOCKET', () => {
  test('a known reference takes nothing in, and an unknown one takes the sources in once', async () => {
    const answer = (reason: string, status: string) =>
      NodeReleaseLiveLogReadResultSchema.parse({
        schema: 'node-release-log-follow/v1',
        status,
        reference: `rlf1_${'a'.repeat(43)}`,
        reason,
      });
    const known = answer('source-unavailable', 'unavailable');
    const mismatched = answer('cursor-mismatch', 'denied');
    const unknown = answer('unknown-reference', 'denied');
    for (const [answers, calls, result] of [
      [[known], ['read'], known],
      [[mismatched], ['read'], mismatched],
      [[unknown, known], ['read', 'take in', 'read'], known],
      [[unknown, unknown], ['read', 'take in', 'read'], unknown],
    ] as const) {
      const made: string[] = [];
      const left = [...answers];
      const read = await readLiveLogTakingIn({
        request: null,
        read: async () => {
          made.push('read');
          return left.shift() ?? unknown;
        },
        takeIn: async () => made.push('take in'),
      });
      expect(read).toEqual(result);
      expect(made).toEqual([...calls]);
    }
  });

  test('installedNodeReadHandlers serves node-release-live-log-read with lazy reconcile and nodeId over Unix socket and read-only client', async () => {
    const fixture = await createResidentFixture();
    const controller = new AbortController();
    const { handlers } = await installedNodeReadHandlers({
      profileFile: fixture.profileFile,
      lifetime: controller.signal,
    });
    const socketPath = path.join(fixture.root, 'resident.sock');
    const service = await startResidentNodeReadService({
      socketPath,
      handlers,
    });
    try {
      // 1. First read for an unreconciled reference triggers lazy reconcile and returns live entries
      const firstRequest = nodeReadRequest({
        operation: 'node-release-live-log-read',
        reference: fixture.first.reference,
      });
      const firstReply = await callResidentNodeRead(firstRequest, { socketPath });
      expect(firstReply.status).toBe('ok');
      if (
        firstReply.status !== 'ok' ||
        firstReply.operation !== 'node-release-live-log-read'
      ) {
        throw new Error('Expected ok node-release-live-log-read response');
      }
      expect(firstReply.result.status).toBe('live');
      if (firstReply.result.status !== 'live') throw new Error('Expected live status');
      expect(firstReply.result.nodeId).toBe('node-live-test');
      expect(firstReply.result.entries.map((entry) => entry.text)).toEqual([
        'hello-from-live-build',
      ]);
      const cursor1 = firstReply.result.nextCursor;
      expect(cursor1).not.toBeNull();

      const indexPath = path.join(fixture.observationStateRoot, 'index.json');
      const indexAfterFirst = JSON.parse(await readFile(indexPath, 'utf8'));
      expect(indexAfterFirst.records).toHaveLength(1);

      // 2. Append a second lifecycle event to owner journal AND a second log line to attempt 1.
      // The service also takes the sources in by itself, so the index says nothing of what a read did:
      // that a known reference takes nothing in is judged below, by the calls.
      const attempt2 = makeAttempt('running');
      const second = await recordAttemptInRuntime(
        fixture.runtimeRoot,
        attempt2,
        stageLogLine('second-attempt-line'),
      );
      await writeFile(
        fixture.first.logPath,
        `${stageLogLine('hello-from-live-build')}${stageLogLine('second-line-on-first')}`,
        'utf8',
      );

      // Read via createNodeReadOnlyClient over the Unix socket transport
      const readOnlyClient = createNodeReadOnlyClient({
        delivery: (request, options) =>
          readResidentNodeFrame(request, { socketPath, signal: options.signal }),
      });
      const secondRead = await readOnlyClient.call(
        nodeReadRequest({
          operation: 'node-release-live-log-read',
          reference: fixture.first.reference,
          after: cursor1,
        }),
      );
      expect(secondRead.status).toBe('supported');
      if (
        secondRead.status !== 'supported' ||
        secondRead.response.status !== 'ok' ||
        secondRead.response.operation !== 'node-release-live-log-read'
      ) {
        throw new Error('Expected supported node-release-live-log-read response');
      }
      const parsedSecond = NodeReleaseLiveLogReadResultSchema.parse(
        secondRead.response.result,
      );
      expect(parsedSecond.status).toBe('live');
      if (parsedSecond.status !== 'live') throw new Error('Expected live status');
      expect(parsedSecond.entries.map((entry) => entry.text)).toEqual([
        'second-line-on-first',
      ]);

      // 3. Reading the UNKNOWN attempt 2 reference DOES trigger lazy reconcile once and resolves it!
      const thirdReply = await callResidentNodeRead(
        nodeReadRequest({
          operation: 'node-release-live-log-read',
          reference: second.reference,
        }),
        { socketPath },
      );
      expect(thirdReply.status).toBe('ok');
      if (
        thirdReply.status !== 'ok' ||
        thirdReply.operation !== 'node-release-live-log-read'
      ) {
        throw new Error('Expected ok response for second attempt');
      }
      expect(thirdReply.result.status).toBe('live');
      if (thirdReply.result.status !== 'live') throw new Error('Expected live status');
      expect(thirdReply.result.entries.map((entry) => entry.text)).toEqual([
        'second-attempt-line',
      ]);

      const indexAfterLazyReconcile = JSON.parse(await readFile(indexPath, 'utf8'));
      expect(indexAfterLazyReconcile.records).toHaveLength(2);

      // 4. Mark attempt 1 verified and drain to terminal 'ended' without duplicate lines
      const verified1: ReleaseAttempt = {
        ...fixture.attempt1,
        status: 'verified',
        stage: 'cleanup',
        currentSha: fixture.attempt1.sha,
        finishedAt: '2026-11-20T10:02:00.000Z',
      };
      await writeReleaseAttempt(
        {
          latest: path.join(fixture.runtimeRoot, 'state/last-release-attempt.json'),
          archive: fixture.first.archivePath,
        },
        verified1,
      );
      const finalReply = await callResidentNodeRead(
        nodeReadRequest({
          operation: 'node-release-live-log-read',
          reference: fixture.first.reference,
          after: parsedSecond.nextCursor,
        }),
        { socketPath },
      );
      expect(finalReply.status).toBe('ok');
      if (
        finalReply.status !== 'ok' ||
        finalReply.operation !== 'node-release-live-log-read'
      ) {
        throw new Error('Expected ok final response');
      }
      expect(finalReply.result.status).toBe('ended');
      if (finalReply.result.status !== 'ended') throw new Error('Expected ended status');
      expect(finalReply.result.entries).toEqual([]);
      expect(finalReply.result.releaseState).toBe('verified');
    } finally {
      controller.abort();
      await service.close();
    }
  });

  test('a line longer than maxBytes is a page of its own, and AbortSignal is respected', async () => {
    const fixture = await createResidentFixture();
    const exporter = createNodeReleaseObservationExporter({
      catalogFile: fixture.catalogFile,
      stateRoot: fixture.observationStateRoot,
      nodeId: 'node-live-test',
    });
    await exporter.reconcile();

    // Case A: single complete JSONL line (~1,500 bytes) > maxBytes (512)
    const longMessage = 'x'.repeat(1_400);
    await writeFile(fixture.first.logPath, stageLogLine(longMessage), 'utf8');

    const reader = createNodeReleaseLiveLogReader({
      stateRoot: fixture.observationStateRoot,
      nodeId: 'node-live-test',
    });
    const alone = await reader({ reference: fixture.first.reference, maxBytes: 512 });
    expect(alone.status).toBe('live');
    if (alone.status !== 'live') throw new Error('Expected live status');
    expect(alone.entries.map(({ text }) => text)).toEqual([longMessage]);
    expect(alone.returnedBytes).toBeGreaterThan(512);

    // Case B: the longest lines a writer makes, read by pages of the default size and of 512 bytes
    const longest = 'y'.repeat(65_300);
    const lines = [longMessage, longest, 'short', longest, 'last'];
    await writeFile(fixture.first.logPath, lines.map(stageLogLine).join(''), 'utf8');
    for (const maxBytes of [undefined, 512]) {
      const told: string[] = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const read = await reader({
          reference: fixture.first.reference,
          after,
          maxBytes,
        });
        if (!('entries' in read)) throw new Error(`the log answered ${read.status}`);
        told.push(...read.entries.map(({ text }) => text));
        after = read.nextCursor;
        if (read.status !== 'truncated') break;
      }
      expect(told).toEqual(lines);
    }

    // Case C: a line no writer makes is a damaged log, not one that has more
    await writeFile(fixture.first.logPath, 'z'.repeat(200_000), 'utf8');
    const damaged = await reader({
      reference: fixture.first.reference,
      maxBytes: 512,
    });
    expect(damaged.status).toBe('unavailable');

    // Case D: already-aborted signal fails fast at lock acquisition
    const aborted = new AbortController();
    aborted.abort(new Error('live-log-aborted'));
    await expect(
      reader({ reference: fixture.first.reference }, aborted.signal),
    ).rejects.toThrow();
  });
});

async function writePublicationLedger(
  versions: ReadonlyArray<{ version: string; detail?: string }>,
): Promise<string> {
  const root = await tempRoot('devkit-pub-max-bytes-');
  const transitions: ReadonlyArray<{ stage: string; state: string }> = [
    { stage: 'gate', state: 'running' },
    { stage: 'publish', state: 'verified' },
  ];
  for (const [index, entry] of versions.entries()) {
    const run = `b0000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    for (const { stage, state } of transitions) {
      const code = await runPublicationObserve({
        args: [
          '--root',
          root,
          '--project',
          'example-project',
          '--registry',
          'npm',
          '--package',
          '@example/pkg',
          '--version',
          entry.version,
          '--tag',
          `v${entry.version}`,
          '--sha',
          String(index + 1)
            .repeat(40)
            .slice(0, 40),
          '--run',
          run,
          '--stages',
          'gate,publish',
          '--stage',
          stage,
          '--state',
          state,
          ...(entry.detail ? ['--detail', entry.detail] : []),
        ],
        write: () => {},
      });
      expect(code).toBe(0);
    }
  }
  return root;
}

describe('O(N) exact maxBytes budget in readPublicationRuns and CLI --max-bytes', () => {
  test('drains multiple pages losslessly with exact UTF-8 byte bound and O(1) rollback', async () => {
    const root = await writePublicationLedger([
      { version: '1.0.0', detail: 'gate ok \u65e5\u672c\u8a9e' },
      { version: '1.1.0', detail: 'second release \ud83d\ude80' },
      { version: '1.2.0', detail: 'third release' },
    ]);

    const full = await readPublicationRuns({ root, strict: true });
    expect(full.status).toBe('ok');
    if (full.status !== 'ok') throw new Error('Expected ok full read');
    expect(full.recordsRead).toBe(6);
    expect(full.complete).toBe(true);

    // Measure a 1-record page size so maxBytes fits 1-2 records per page and splits a run across pages
    const oneRecord = await readPublicationRuns({ root, limit: 1, strict: true });
    if (oneRecord.status !== 'ok') throw new Error('Expected ok single record page');
    const oneRecordBytes = Buffer.byteLength(JSON.stringify(oneRecord), 'utf8');
    const budget = oneRecordBytes + 220;

    const drainedEventIds: string[] = [];
    let cursor: string | null = null;
    let totalRecordsRead = 0;
    let pageCount = 0;
    while (true) {
      const page = await readPublicationRuns({
        root,
        cursor,
        maxBytes: budget,
        strict: true,
      });
      expect(page.status).toBe('ok');
      if (page.status !== 'ok') throw new Error('Expected ok bounded page');
      const serializedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(serializedBytes).toBeLessThanOrEqual(budget);
      expect(page.recordsRead).toBeGreaterThanOrEqual(1);
      pageCount += 1;
      totalRecordsRead += page.recordsRead;
      for (const run of page.runs) {
        for (const stage of run.stages) drainedEventIds.push(stage.eventId);
      }
      cursor = page.nextCursor;
      if (page.complete) break;
    }

    expect(pageCount).toBeGreaterThan(1);
    expect(totalRecordsRead).toBe(6);
    const fullEventIds = full.runs.flatMap((run) =>
      run.stages.map((stage) => stage.eventId),
    );
    expect(drainedEventIds).toEqual(fullEventIds);
  });

  test('enforces exact byte boundary (B fits both records, B-1 rolls back second record cleanly)', async () => {
    const root = await writePublicationLedger([{ version: '2.0.0', detail: 'exact' }]);
    const twoRecords = await readPublicationRuns({ root, strict: true });
    expect(twoRecords.status).toBe('ok');
    if (twoRecords.status !== 'ok') throw new Error('Expected ok 2-record page');
    expect(twoRecords.recordsRead).toBe(2);
    expect(twoRecords.complete).toBe(true);

    const exactBytes = Buffer.byteLength(JSON.stringify(twoRecords), 'utf8');

    const exactFit = await readPublicationRuns({
      root,
      maxBytes: exactBytes,
      strict: true,
    });
    expect(exactFit.status).toBe('ok');
    if (exactFit.status !== 'ok') throw new Error('Expected ok exact fit');
    expect(exactFit.recordsRead).toBe(2);
    expect(exactFit.complete).toBe(true);

    const oneByteLess = await readPublicationRuns({
      root,
      maxBytes: exactBytes - 1,
      strict: true,
    });
    expect(oneByteLess.status).toBe('ok');
    if (oneByteLess.status !== 'ok') throw new Error('Expected ok rollback page');
    expect(oneByteLess.recordsRead).toBe(1);
    expect(oneByteLess.complete).toBe(false);
    expect(oneByteLess.runs).toHaveLength(1);
    expect(oneByteLess.runs[0]?.stages).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(oneByteLess), 'utf8')).toBeLessThanOrEqual(
      exactBytes - 1,
    );
  });

  test('returns oversized when record 0 or an empty-page envelope exceeds maxBytes, including CLI JSON and human modes', async () => {
    const root = await writePublicationLedger([{ version: '3.0.0' }]);
    const recordZeroOversized = await readPublicationRuns({
      root,
      maxBytes: 128,
      strict: true,
    });
    expect(recordZeroOversized.status).toBe('oversized');
    if (recordZeroOversized.status !== 'oversized') {
      throw new Error('Expected oversized refusal');
    }
    expect(recordZeroOversized.maxBytes).toBe(128);
    expect(recordZeroOversized.observedBytes).toBeGreaterThan(128);
    expect(recordZeroOversized.cursor).toBe('v1-00000000000000000001');

    // Empty journal oversized check in SDK + fast-path preparePublicationRead + human CLI
    const emptyRoot = await tempRoot('devkit-pub-empty-');
    const emptyOversized = await readPublicationRuns({
      root: emptyRoot,
      maxBytes: 32,
      strict: true,
    });
    expect(emptyOversized.status).toBe('oversized');
    if (emptyOversized.status !== 'oversized') {
      throw new Error('Expected empty oversized refusal');
    }
    expect(emptyOversized.cursor).toBeNull();
    expect(emptyOversized.observedBytes).toBeGreaterThan(32);

    const preparedEmpty = await preparePublicationRead({
      args: ['--root', emptyRoot, '--max-bytes', '32', '--format', 'json'],
    });
    expect(preparedEmpty.head).not.toBeNull();
    const parsedHead = PublicationRunsPageSchema.parse(
      JSON.parse(preparedEmpty.head ?? '{}'),
    );
    expect(parsedHead.status).toBe('oversized');

    const jsonLines: string[] = [];
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--max-bytes', '128', '--format', 'json'],
        write: (line) => jsonLines.push(line),
      }),
    ).toBe(0);
    const cliJson = PublicationRunsPageSchema.parse(JSON.parse(jsonLines.join('\n')));
    expect(cliJson.status).toBe('oversized');

    const humanLines: string[] = [];
    expect(
      await runPublicationRunsRead({
        args: ['--root', root, '--max-bytes', '128', '--format', 'human'],
        write: (line) => humanLines.push(line),
      }),
    ).toBe(0);
    expect(humanLines.join('\n')).toContain('--max-bytes');
    expect(humanLines.join('\n')).toContain('128');

    // Non-publication record at index 0: advances cleanly if envelope fits, oversized if not
    const nonPubRoot = await tempRoot('devkit-pub-nonpub-');
    await appendObservationEvent(nonPubRoot, {
      eventId: `release-lifecycle-${'f'.repeat(64)}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: '2026-11-20T10:00:00.000Z',
      observation: OBSERVATION,
      invocationId: randomUUID(),
      attemptId: null,
      sha: 'a'.repeat(40),
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'operator',
        state: 'running',
        operatorStage: 'repository',
        productionStage: null,
        transitionOrdinal: 1,
        evidence: { kind: 'result', path: null },
      },
    });
    const nonPubOversized = await readPublicationRuns({
      root: nonPubRoot,
      maxBytes: 64,
      strict: true,
    });
    expect(nonPubOversized.status).toBe('oversized');
    const nonPubOk = await readPublicationRuns({
      root: nonPubRoot,
      maxBytes: 512,
      strict: true,
    });
    expect(nonPubOk.status).toBe('ok');
    if (nonPubOk.status === 'ok') {
      expect(nonPubOk.recordsRead).toBe(1);
      expect(nonPubOk.runs).toEqual([]);
      expect(nonPubOk.complete).toBe(true);
    }
  });
});
