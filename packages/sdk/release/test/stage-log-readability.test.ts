import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { StageLog } from '../src/engine/stage-log.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { MAX_RELEASE_LOG_SLICE_BYTES } from '../src/node/read/read-inputs.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { createReleaseLogArtifactReader } from '../src/release/log-artifact.ts';
import {
  MAX_RELEASE_LOG_ARTIFACT_BYTES,
  type StageLogEntry,
  StageLogEntrySchema,
} from '../src/release/log-artifact-contract.ts';

const tempRoot = temporaryRoots();

async function fixture(secrets: string[] = []) {
  const root = await tempRoot('stage-log-readability-');
  const identity = {
    invocationId: randomUUID(),
    attemptId: randomUUID(),
    sha: 'a'.repeat(40),
  };
  const file = path.join(
    root,
    'state/runtime/attempts',
    `${identity.sha}-${identity.attemptId}.log.jsonl`,
  );
  const log = new StageLog(file, secrets, identity);
  log.stageStarted('prepare', 'Prepare', 1);
  const finish = async () => {
    const evidence = log.stageFinished('prepare', 1);
    await log.flush();
    if (evidence?.status !== 'available') throw new Error('Missing log artifact');
    expect(evidence.reference.byteLength).toBeLessThanOrEqual(
      MAX_RELEASE_LOG_ARTIFACT_BYTES,
    );
    const bytes = await readFile(file, 'utf8');
    const lines = bytes.trimEnd().split('\n');
    expect(
      Math.max(...lines.map((line) => Buffer.byteLength(`${line}\n`))),
    ).toBeLessThanOrEqual(MAX_RELEASE_LOG_SLICE_BYTES);
    const record = await appendObservationEvent(
      root,
      ReleaseLifecycleEventSchema.parse({
        eventId: `release-lifecycle-${'1'.repeat(64)}`,
        eventType: 'release.lifecycle/v1',
        occurredAt: new Date().toISOString(),
        ...identity,
        observation: {
          schemaVersion: 1,
          projectId: 'fixture',
          deploymentId: 'fixture',
          environment: 'test',
        },
        payload: {
          schemaVersion: 1,
          releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
          phase: 'production',
          state: 'failed',
          operatorStage: null,
          productionStage: 'prepare',
          transitionOrdinal: 1,
          evidence: { kind: 'attempt', path: null },
          logArtifact: evidence,
        },
      }),
    );
    const reader = createReleaseLogArtifactReader({ runtimeRoot: root });
    const input = {
      cursor: record.cursor,
      sha256: evidence.reference.sha256,
      attemptId: identity.attemptId,
      maxBytes: MAX_RELEASE_LOG_SLICE_BYTES,
      maxLines: 200,
    };
    const entries: StageLogEntry[] = [];
    let afterLine: string | null = null;
    let pages = 0;
    do {
      const page = await reader({ ...input, afterLine });
      if (page.status !== 'ok')
        throw new Error(`Reader refused: ${JSON.stringify(page)}`);
      expect(page.returnedBytes).toBeLessThanOrEqual(input.maxBytes);
      entries.push(...page.entries);
      afterLine = page.nextCursor;
      expect(++pages).toBeLessThanOrEqual(lines.length);
    } while (afterLine !== null);
    expect(entries).toEqual(
      lines.map((line) => StageLogEntrySchema.parse(JSON.parse(line))),
    );
    expect(await reader({ ...input, sha256: '0'.repeat(64) })).toEqual({
      status: 'unknown-reference',
    });
    expect(await reader({ ...input, attemptId: randomUUID() })).toEqual({
      status: 'unknown-reference',
    });
    return { entries, bytes, evidence: evidence.reference, pages };
  };
  return { log, finish };
}

test.each([
  ['burst of complete lines', `${'noise '.repeat(200)}\n`.repeat(128)],
  ['unterminated JSON escapes', '\u0000'.repeat(32_768)],
  ['UTF-8 and JSON escapes', '🤖\u0001\\"\t\r'.repeat(6_000)],
  ['redaction expansion', 'secr'.repeat(8_000)],
])('every serialized output entry is readable: %s', async (_label, output) => {
  const { log, finish } = await fixture(['secr']);
  const command = log.commandStarted('gate');
  log.output(command, output);
  log.commandFinished(command, 0);
  const result = await finish();
  expect(
    result.entries
      .filter((entry) => entry.type === 'output')
      .map((entry) => entry.text)
      .join(''),
  ).toBe(output.replaceAll('secr', '[redacted]').replace(/\n$/, ''));
  expect(result.evidence.truncated).toBeFalse();
  expect(result.pages).toBeGreaterThan(1);
});

test('redacts a secret crossing an oversized carry boundary before splitting persisted entries', async () => {
  const secret = 'cross-boundary-sensitive';
  const { log, finish } = await fixture([secret]);
  const command = log.commandStarted('gate');
  const prefix = 'x'.repeat(40_000 - 4_095 - 6);
  const output = prefix + secret + 'y'.repeat(40_000 - prefix.length - secret.length);
  log.output(command, output);
  log.commandFinished(command, 0);
  const { entries, bytes } = await finish();
  expect(bytes).not.toContain('cross-');
  expect(
    entries
      .filter((entry) => entry.type === 'output')
      .map((entry) => entry.text)
      .join(''),
  ).toBe(output.replaceAll(secret, '[redacted]'));
});

test('flushing an open stream preserves an incomplete multiline secret', async () => {
  const secret = 'first-part\nsecond-part';
  const { log, finish } = await fixture([secret]);
  const command = log.commandStarted('gate');
  log.output(command, 'visible\nfirst-part\nsecond-');
  await log.flush();
  log.output(command, 'part done\n');
  log.commandFinished(command, 0);
  const { entries, bytes } = await finish();
  expect(bytes.includes('first-part')).toBeFalse();
  expect(
    entries.filter((entry) => entry.type === 'output').map((entry) => entry.text),
  ).toEqual(['visible', '[redacted] done']);
});

test('a known secret larger than the normal carry ceiling completes without losing progress', async () => {
  const secret = 'a'.repeat(50_000);
  const { log, finish } = await fixture([secret]);
  const command = log.commandStarted('gate');
  log.output(command, 'a'.repeat(60_000));
  log.output(command, 'a'.repeat(60_000));
  log.commandFinished(command, 0);
  const { entries } = await finish();
  expect(
    entries
      .filter((entry) => entry.type === 'output')
      .map((entry) => entry.text)
      .join(''),
  ).toBe(`[redacted][redacted]${'a'.repeat(20_000)}`);
});

test('oversized structural text is explicitly truncated without duplicating command verdicts', async () => {
  const { log, finish } = await fixture();
  const text = '\u0000'.repeat(15_000);
  const command = log.commandStarted(text);
  log.output(command, '\u0000'.repeat(9_000), 'stdout');
  log.output(command, '\u0000'.repeat(9_000), 'stderr');
  log.commandFinished(command, 17);
  log.evidence(text);
  log.failure(text);
  const { entries, evidence } = await finish();
  expect(evidence.truncated).toBeTrue();
  expect(evidence.sourceBytes).toBeGreaterThan(evidence.byteLength);
  const finished = entries.filter((entry) => entry.type === 'command-finish');
  expect(finished).toHaveLength(1);
  expect(finished[0]?.exitCode).toBe(17);
  expect(finished[0]?.diagnostic?.stdout).toHaveLength(4_096);
  expect(finished[0]?.diagnostic?.stderr).toHaveLength(4_096);
  expect(
    entries
      .filter((entry) =>
        ['command-start', 'command-finish', 'evidence', 'failure'].includes(entry.type),
      )
      .every(
        (entry) => entry.fragment && entry.text.endsWith('[stage log text truncated]'),
      ),
  ).toBeTrue();
});

test('both streams retain bounded UTF-8 failure tails and a late verdict after burst truncation', async () => {
  const secret = 'split-stream-secret';
  const { log, finish } = await fixture([secret]);
  const noisy = log.commandStarted('noisy success');
  log.output(noisy, `${'noisy-success '.padEnd(1_038, 'x')}\n`.repeat(1_024));
  log.commandFinished(noisy, 0);
  for (const exit of [17, 23]) {
    const command = log.commandStarted(`failure ${exit}`);
    for (const stream of ['stdout', 'stderr'] satisfies ('stdout' | 'stderr')[]) {
      log.output(command, `${'🤖'.repeat(2_000)}${exit}-${stream} split-stream-`, stream);
      log.output(command, 'secret Expected A Received B\n', stream);
    }
    log.commandFinished(command, exit);
  }
  const late = log.commandStarted('late success');
  log.commandFinished(late, 0);
  const { entries, bytes, evidence } = await finish();
  expect(evidence.truncated).toBeTrue();
  expect(evidence.sourceBytes).toBeGreaterThan(evidence.byteLength);
  expect(bytes).not.toContain(secret);
  const failed = entries.filter(
    (entry) => entry.type === 'command-finish' && entry.exitCode !== 0,
  );
  expect(failed.map((entry) => entry.exitCode)).toEqual([17, 23]);
  for (const entry of failed) {
    for (const stream of ['stdout', 'stderr'] satisfies ('stdout' | 'stderr')[]) {
      const tail = entry.diagnostic?.[stream];
      expect(tail).toContain(
        `${entry.exitCode}-${stream} [redacted] Expected A Received B`,
      );
      expect(tail).not.toContain('\ufffd');
      expect(Buffer.byteLength(tail ?? '')).toBeLessThanOrEqual(4_096);
    }
  }
  expect(
    entries.find((entry) => entry.type === 'command-finish' && entry.commandId === late)
      ?.exitCode,
  ).toBe(0);
});
