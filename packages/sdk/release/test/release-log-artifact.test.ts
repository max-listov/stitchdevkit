import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { StageLog } from '../src/engine/stage-log.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { MAX_RELEASE_LOG_SLICE_BYTES } from '../src/node/read/read-inputs.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { createReleaseLogArtifactReader } from '../src/release/log-artifact.ts';
import {
  MAX_RELEASE_LOG_ARTIFACT_BYTES,
  type ReleaseLogArtifactEvidence,
  ReleaseLogArtifactReadInputSchema,
  ReleaseLogArtifactReferenceSchema,
} from '../src/release/log-artifact-contract.ts';
import { runReleaseEngineCli } from '../src/runner/runner.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const sha = 'a'.repeat(40);
const observation = {
  schemaVersion: 1,
  projectId: 'fixture-project',
  deploymentId: 'fixture-deployment',
  environment: 'test',
};

const StrictConsumerLogSliceSchema = z.strictObject({
  status: z.literal('ok'),
  schemaVersion: z.literal(1),
  artifactType: z.literal('release-log'),
  artifactId: z.string().regex(/^release-log-[0-9a-f]{64}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  lifecycleCursor: z.string().regex(/^v1-[0-9]{20}$/),
  invocationId: z.uuid(),
  attemptId: z.uuid(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  stage: z.string().min(1),
  transitionOrdinal: z.number().int().positive(),
  byteOffset: z.number().int().nonnegative(),
  byteLength: z.number().int().positive(),
  lineCount: z.number().int().positive(),
  sourceBytes: z.number().int().positive(),
  truncated: z.boolean(),
  capturedAt: z.iso.datetime(),
  retentionDays: z.literal(30),
  entries: z.array(z.unknown()),
  returnedBytes: z.number().int().nonnegative(),
  nextCursor: z
    .string()
    .regex(/^v1-[0-9]{20}$/)
    .nullable(),
});

async function artifactFixture(input: {
  invocationId: string;
  attemptId: string;
  ordinal?: number;
  output?: string;
}) {
  const root = await tempRoot('stitchdevkit-release-log-artifact-');
  const attemptsRoot = path.join(root, 'state/runtime/attempts');
  await mkdir(attemptsRoot, { recursive: true });
  const logPath = path.join(attemptsRoot, `${sha}-${input.attemptId}.log.jsonl`);
  const log = new StageLog(logPath, ['secret-value'], {
    invocationId: input.invocationId,
    attemptId: input.attemptId,
    sha,
  });
  const ordinal = input.ordinal ?? 1;
  log.stageStarted('build', 'Build exact candidate', ordinal);
  const commandId = log.commandStarted('bun run build');
  log.output(commandId, input.output ?? 'first\nsecret-value\nthird\n');
  log.commandFinished(commandId, 0);
  const evidence = log.stageFinished('build', 25);
  await log.flush();
  if (evidence?.status !== 'available') {
    throw new Error('Fixture log artifact was not captured');
  }
  const event = ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${String(ordinal).padStart(64, '0')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: new Date().toISOString(),
    observation,
    invocationId: input.invocationId,
    attemptId: input.attemptId,
    sha,
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'production',
      state: 'running',
      operatorStage: null,
      productionStage: 'build',
      transitionOrdinal: ordinal,
      evidence: { kind: 'attempt', path: null },
      logArtifact: evidence,
    },
  });
  const record = await appendObservationEvent(root, event);
  return { root, logPath, evidence, record };
}

function availableReference(evidence: ReleaseLogArtifactEvidence) {
  if (evidence.status !== 'available') {
    throw new Error('Expected available log artifact evidence');
  }
  return evidence.reference;
}

describe('bounded release log artifacts', () => {
  test('reads failed-stage and cleanup artifacts as separate bounded evidence', async () => {
    const root = await tempRoot('stitchdevkit-release-log-failure-');
    const invocationId = '10000000-0000-4000-8000-000000000031';
    const attemptId = '20000000-0000-4000-8000-000000000031';
    const logPath = path.join(
      root,
      'state/runtime/attempts',
      `${sha}-${attemptId}.log.jsonl`,
    );
    await mkdir(path.dirname(logPath), { recursive: true });
    const log = new StageLog(logPath, [], { invocationId, attemptId, sha });
    log.stageStarted('verify', 'Verify', 7);
    const verifyCommand = log.commandStarted('verify');
    log.output(verifyCommand, 'readiness failed\n');
    log.commandFinished(verifyCommand, 1);
    const verify = log.stageFinished('verify', 20);
    log.stageStarted('cleanup', 'Cleanup', 8);
    const cleanupCommand = log.commandStarted('cleanup');
    log.output(cleanupCommand, 'cleanup complete\n');
    log.commandFinished(cleanupCommand, 0);
    const cleanup = log.stageFinished('cleanup', 10);
    await log.flush();
    if (verify?.status !== 'available' || cleanup?.status !== 'available') {
      throw new Error('Fixture did not capture both stage artifacts');
    }
    const event = ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${'3'.repeat(64)}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: new Date().toISOString(),
      observation,
      invocationId,
      attemptId,
      sha,
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'production',
        state: 'failed',
        operatorStage: null,
        productionStage: 'verify',
        transitionOrdinal: 7,
        evidence: { kind: 'attempt', path: null },
        logArtifact: verify,
        cleanupLogArtifact: cleanup,
      },
    });
    const record = await appendObservationEvent(root, event);
    const reader = createReleaseLogArtifactReader({ runtimeRoot: root });
    const failureSlice = await reader({
      cursor: record.cursor,
      sha256: verify.reference.sha256,
      attemptId,
    });
    const cleanupSlice = await reader({
      cursor: record.cursor,
      sha256: cleanup.reference.sha256,
      attemptId,
    });
    expect(failureSlice).toMatchObject({ status: 'ok', stage: 'verify' });
    expect(cleanupSlice).toMatchObject({ status: 'ok', stage: 'cleanup' });
  });

  test('owner command emits the canonical slice accepted by a strict consumer', async () => {
    const fixture = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000000',
      attemptId: '20000000-0000-4000-8000-000000000000',
    });
    const reference = availableReference(fixture.evidence);
    const owner = await createReleaseFixture();
    const output: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((value) => {
      output.push(String(value));
    });
    try {
      await runReleaseEngineCli(
        { ...owner.project, runtimeRoot: fixture.root },
        owner.publisherRoot,
        [
          'release-log-read',
          '--cursor',
          fixture.record.cursor,
          '--digest',
          reference.sha256,
          '--attempt',
          reference.attemptId,
          '--max-lines',
          '2',
        ],
      );
    } finally {
      log.mockRestore();
    }
    const payload = output.at(-1);
    if (!payload) throw new Error('Owner command returned no JSON payload');
    const parsed = StrictConsumerLogSliceSchema.parse(JSON.parse(payload));
    expect(parsed).toMatchObject({
      artifactId: reference.artifactId,
      sha256: reference.sha256,
      lifecycleCursor: fixture.record.cursor,
      invocationId: reference.invocationId,
      attemptId: reference.attemptId,
      transitionOrdinal: reference.transitionOrdinal,
    });
  });

  test('reads redacted exact-stage slices only through a lifecycle cursor', async () => {
    const fixture = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000001',
      attemptId: '20000000-0000-4000-8000-000000000001',
    });
    const reference = availableReference(fixture.evidence);
    const reader = createReleaseLogArtifactReader({ runtimeRoot: fixture.root });
    const first = await reader({
      cursor: fixture.record.cursor,
      sha256: reference.sha256,
      attemptId: reference.attemptId,
      maxLines: 2,
    });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('Expected first log slice');
    expect(first.entries).toHaveLength(2);
    expect(first.nextCursor).toBe('v1-00000000000000000002');

    const rest = await reader({
      cursor: fixture.record.cursor,
      sha256: reference.sha256,
      attemptId: reference.attemptId,
      afterLine: first.nextCursor,
      maxLines: 20,
    });
    expect(rest.status).toBe('ok');
    if (rest.status !== 'ok') throw new Error('Expected remaining log slice');
    expect(rest.nextCursor).toBeNull();
    expect(JSON.stringify([...first.entries, ...rest.entries])).not.toContain(
      'secret-value',
    );
    expect(JSON.stringify(rest.entries)).toContain('[redacted]');
    expect(() =>
      ReleaseLogArtifactReadInputSchema.parse({
        cursor: fixture.record.cursor,
        sha256: reference.sha256,
        attemptId: reference.attemptId,
        path: fixture.logPath,
      }),
    ).toThrow();
  });

  test('does not mix overlapping invocations for the same release SHA', async () => {
    const left = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000011',
      attemptId: '20000000-0000-4000-8000-000000000011',
      output: 'left\n',
    });
    const right = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000012',
      attemptId: '20000000-0000-4000-8000-000000000012',
      output: 'right\n',
    });
    const rightReference = availableReference(right.evidence);
    const result = await createReleaseLogArtifactReader({ runtimeRoot: left.root })({
      cursor: left.record.cursor,
      sha256: rightReference.sha256,
      attemptId: rightReference.attemptId,
    });
    expect(result).toEqual({ status: 'unknown-reference' });
  });

  test('rejects lifecycle identity that disagrees with its artifact reference', async () => {
    const fixture = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000019',
      attemptId: '20000000-0000-4000-8000-000000000019',
    });
    const reference = availableReference(fixture.evidence);
    const mismatched = ReleaseLifecycleEventSchema.parse({
      ...fixture.record,
      eventId: `release-lifecycle-${'d'.repeat(64)}`,
      payload: {
        ...fixture.record.payload,
        transitionOrdinal: reference.transitionOrdinal + 1,
      },
    });
    const record = await appendObservationEvent(fixture.root, mismatched);
    expect(
      await createReleaseLogArtifactReader({ runtimeRoot: fixture.root })({
        cursor: record.cursor,
        sha256: reference.sha256,
        attemptId: reference.attemptId,
      }),
    ).toEqual({ status: 'identity-mismatch' });
  });

  test('returns typed digest, expiry, oversized and cursor outcomes', async () => {
    const fixture = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000021',
      attemptId: '20000000-0000-4000-8000-000000000021',
    });
    const reference = availableReference(fixture.evidence);
    const reader = createReleaseLogArtifactReader({ runtimeRoot: fixture.root });
    const original = await readFile(fixture.logPath, 'utf8');
    await writeFile(fixture.logPath, original.replace('Build exact', 'Build other'));
    const mismatch = await reader({
      cursor: fixture.record.cursor,
      sha256: reference.sha256,
      attemptId: reference.attemptId,
    });
    expect(mismatch.status).toBe('digest-mismatch');

    await unlink(fixture.logPath);
    expect(
      await reader({
        cursor: fixture.record.cursor,
        sha256: reference.sha256,
        attemptId: reference.attemptId,
      }),
    ).toEqual({ status: 'expired-retention' });

    await writeFile(fixture.logPath, original);
    const invalidCursor = await reader({
      cursor: fixture.record.cursor,
      sha256: reference.sha256,
      attemptId: reference.attemptId,
      afterLine: 'v1-00000000000000009999',
    });
    expect(invalidCursor.status).toBe('invalid-cursor');

    const oversizedReference = ReleaseLogArtifactReferenceSchema.parse({
      ...reference,
      byteLength: MAX_RELEASE_LOG_ARTIFACT_BYTES + 1,
      sourceBytes: MAX_RELEASE_LOG_ARTIFACT_BYTES + 1,
    });
    const oversizedEvent = ReleaseLifecycleEventSchema.parse({
      ...fixture.record,
      eventId: `release-lifecycle-${'f'.repeat(64)}`,
      payload: {
        ...fixture.record.payload,
        logArtifact: { status: 'available', reference: oversizedReference },
      },
    });
    const oversizedRecord = await appendObservationEvent(fixture.root, oversizedEvent);
    expect(
      await reader({
        cursor: oversizedRecord.cursor,
        sha256: oversizedReference.sha256,
        attemptId: oversizedReference.attemptId,
      }),
    ).toEqual({
      status: 'oversized',
      maxBytes: MAX_RELEASE_LOG_ARTIFACT_BYTES,
      observedBytes: MAX_RELEASE_LOG_ARTIFACT_BYTES + 1,
    });
  });

  test('truncates excess output while preserving structural stage evidence', async () => {
    const fixture = await artifactFixture({
      invocationId: '10000000-0000-4000-8000-000000000031',
      attemptId: '20000000-0000-4000-8000-000000000031',
      output: `${'x'.repeat(MAX_RELEASE_LOG_ARTIFACT_BYTES)}\n`,
    });
    const reference = availableReference(fixture.evidence);
    expect(reference.truncated).toBeTrue();
    expect(reference.byteLength).toBeLessThanOrEqual(MAX_RELEASE_LOG_ARTIFACT_BYTES);
    expect(reference.sourceBytes).toBeGreaterThan(reference.byteLength);
    const read = createReleaseLogArtifactReader({ runtimeRoot: fixture.root });
    const types = [];
    let afterLine: string | null = null;
    do {
      const result = await read({
        cursor: fixture.record.cursor,
        sha256: reference.sha256,
        attemptId: reference.attemptId,
        afterLine,
        maxBytes: MAX_RELEASE_LOG_SLICE_BYTES,
      });
      if (result.status !== 'ok')
        throw new Error(`Expected bounded artifact: ${result.status}`);
      types.push(...result.entries.map((entry) => entry.type));
      afterLine = result.nextCursor;
    } while (afterLine !== null);
    expect(types).toContain('output');
    expect(types.filter((type) => type !== 'output')).toEqual([
      'stage-start',
      'command-start',
      'command-finish',
      'stage-finish',
    ]);
  });

  test('keeps historical lifecycle events readable with no invented artifact', () => {
    const historical = ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${'e'.repeat(64)}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: new Date().toISOString(),
      observation,
      invocationId: '10000000-0000-4000-8000-000000000041',
      attemptId: null,
      sha,
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'operator',
        state: 'not-launched',
        operatorStage: null,
        productionStage: null,
        transitionOrdinal: 0,
        evidence: { kind: 'result', path: null },
      },
    });
    expect(historical.payload.logArtifact).toBeNull();
    expect(historical.payload.plannedStages).toBeNull();
  });

  test('the owner command rejects path and shell-shaped options', async () => {
    const fixture = await createReleaseFixture();
    await expect(
      runReleaseEngineCli(fixture.project, fixture.publisherRoot, [
        'release-log-read',
        '--path',
        '/etc/passwd',
      ]),
    ).rejects.toThrow('Unknown release-log-read option: --path');
    await expect(
      runReleaseEngineCli(fixture.project, fixture.publisherRoot, [
        'release-log-read',
        '--command',
        'cat',
      ]),
    ).rejects.toThrow('Unknown release-log-read option: --command');
  });
});
