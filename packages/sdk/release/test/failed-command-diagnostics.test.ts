import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { StageLog } from '../src/engine/stage-log.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { createReleaseLogArtifactReader } from '../src/release/log-artifact.ts';
import {
  MAX_RELEASE_LOG_ARTIFACT_BYTES,
  StageLogEntrySchema,
} from '../src/release/log-artifact-contract.ts';

const tempRoot = temporaryRoots();

test('parallel failed commands retain independent redacted tails after a successful sibling exhausts output', async () => {
  const root = await tempRoot('failed-command-tail-');
  const identity = {
    invocationId: '10000000-0000-4000-8000-000000000001',
    attemptId: '20000000-0000-4000-8000-000000000001',
    sha: 'a'.repeat(40),
  };
  const file = path.join(
    root,
    'state/runtime/attempts',
    `${identity.sha}-${identity.attemptId}.log.jsonl`,
  );
  const log = new StageLog(file, ['secret-canary'], identity);
  log.stageStarted('prepare', 'Prepare', 1);
  const noisy = log.commandStarted('backend tests');
  const frontend = log.commandStarted('frontend tests');
  const other = log.commandStarted('other failing gate');
  for (let chunk = 0; chunk < 500; chunk++) log.output(noisy, `${'noise'.repeat(200)}\n`);
  log.commandFinished(noisy, 0);
  log.output(
    frontend,
    `${'earlier stderr\n'.repeat(2000)}assertion-canary: source.ts:17 secret-`,
    'stderr',
  );
  log.output(
    frontend,
    `canary ${'context '.repeat(200)}\nExpected X received Y\n`,
    'stderr',
  );
  log.output(other, 'other-canary source.ts:23\n', 'stdout');
  log.commandFinished(frontend, 1);
  log.commandFinished(other, 2);
  const later = log.commandStarted('successful gate after overflow');
  log.output(later, 'success\n');
  log.commandFinished(later, 0);
  const evidence = log.stageFinished('prepare', 1);
  await log.flush();
  expect(evidence?.status).toBe('available');
  if (evidence?.status !== 'available') throw new Error('No bounded artifact');
  expect(evidence.reference.truncated).toBeTrue();
  expect(evidence.reference.byteLength).toBeLessThanOrEqual(
    MAX_RELEASE_LOG_ARTIFACT_BYTES,
  );
  const bytes = await readFile(file, 'utf8');
  expect(bytes).not.toContain('secret-canary');
  const entries = bytes
    .trim()
    .split('\n')
    .map((line) => StageLogEntrySchema.parse(JSON.parse(line)));
  const failed = entries.filter(
    (entry) => entry.type === 'command-finish' && entry.exitCode !== 0,
  );
  expect(
    entries
      .filter((entry) => entry.type === 'output')
      .some((entry) => entry.text.includes('assertion-canary')),
  ).toBeFalse();
  expect(failed.map((entry) => [entry.commandId, entry.text, entry.exitCode])).toEqual([
    [frontend, 'frontend tests', 1],
    [other, 'other failing gate', 2],
  ]);
  expect(failed[0]?.diagnostic?.stderr).toContain(
    'assertion-canary: source.ts:17 [redacted]',
  );
  expect(failed[0]?.diagnostic?.truncated).toBeTrue();
  expect(failed[1]?.diagnostic?.stdout).toContain('other-canary source.ts:23');
  expect(
    entries.find((entry) => entry.commandId === later && entry.type === 'command-finish')
      ?.exitCode,
  ).toBe(0);
  const event = ReleaseLifecycleEventSchema.parse({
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
  });
  expect(JSON.stringify(event)).not.toContain('assertion-canary');
  expect(JSON.stringify(log.slowestCommands())).not.toContain('assertion-canary');
  const record = await appendObservationEvent(root, event);
  const read = createReleaseLogArtifactReader({ runtimeRoot: root });
  const readEntries = [];
  let afterLine: string | null = null;
  do {
    const page = await read({
      cursor: record.cursor,
      sha256: evidence.reference.sha256,
      attemptId: identity.attemptId,
      afterLine,
      maxBytes: 65_536,
      maxLines: 200,
    });
    if (page.status !== 'ok')
      throw new Error(`Native artifact reader refused: ${page.status}`);
    readEntries.push(...page.entries);
    afterLine = page.nextCursor;
  } while (afterLine !== null);
  expect(
    readEntries.find(
      (entry) => entry.commandId === frontend && entry.type === 'command-finish',
    )?.diagnostic?.stderr,
  ).toContain('assertion-canary: source.ts:17 [redacted]');
});
