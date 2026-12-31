import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  writeReleaseAttempt,
  writeReleaseInvocationPointer,
} from '../src/engine/attempt.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../src/engine/stage-log.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { runNodeReleaseLogFollow } from '../src/node/release/log-follow-cli.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';

afterEach(async () => {
  deactivateStageLog();
});
const tempRoot = temporaryRoots();

const observation = {
  schemaVersion: 1,
  projectId: 'live-log-fixture',
  deploymentId: 'primary',
  environment: 'production',
};

function runningAttempt() {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: randomUUID(),
    invocationId: randomUUID(),
    observation,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: 'running',
    stage: 'build',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    transitionAt: new Date().toISOString(),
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

async function fixture() {
  const root = await tempRoot('devkit-live-release-log-');
  const runtimeRoot = path.join(root, 'runtime');
  const attemptsRoot = path.join(runtimeRoot, 'state/runtime/attempts');
  const invocationsRoot = path.join(runtimeRoot, 'state/runtime/invocations');
  const nodeState = path.join(root, 'node');
  const catalogFile = path.join(root, 'catalog.json');
  await mkdir(attemptsRoot, { recursive: true });
  await mkdir(invocationsRoot, { recursive: true });
  const attempt = runningAttempt();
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
  const event = projectLifecycleEventFromAttempt(attempt);
  if (!event?.payload.liveLogReference) throw new Error('live reference missing');
  await appendObservationEvent(runtimeRoot, event);
  await writeFile(
    catalogFile,
    `${JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity: observation,
            runtimeRoot,
            targets: [],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: new Date().toISOString(),
          },
        ],
      }),
    )}\n`,
  );
  return {
    root,
    runtimeRoot,
    attemptsRoot,
    catalogFile,
    nodeState,
    attempt,
    reference: event.payload.liveLogReference,
    exporter: createNodeReleaseObservationExporter({
      catalogFile,
      stateRoot: nodeState,
      nodeId: 'test-node',
    }),
  };
}

describe('node release log follow', () => {
  test('a standalone live log follower remains independent of resident shutdown', async () => {
    const source = await fixture();
    const log = new StageLog(
      path.join(
        source.attemptsRoot,
        `${source.attempt.sha}-${source.attempt.attemptId}.log.jsonl`,
      ),
      [],
      {
        invocationId: source.attempt.invocationId ?? '',
        attemptId: source.attempt.attemptId,
        sha: source.attempt.sha,
      },
    );
    log.stageStarted('build', 'Build', 1);
    await log.flush();
    const unused = async () => {
      throw new Error('unused read');
    };
    const resident = await startResidentNodeReadService({
      socketPath: path.join(source.root, 'resident.sock'),
      handlers: {
        snapshot: unused,
        failures: unused,
        targets: unused,
        observations: unused,
        plane: unused,
        ports: unused,
        routes: unused,
        databases: unused,
        receipt: unused,
        log: unused,
      },
    });
    const followModule = path.resolve(
      import.meta.dir,
      '../src/node/release/log-follow-cli.ts',
    );
    const exporterModule = path.resolve(
      import.meta.dir,
      '../src/node/observation/release-exporter.ts',
    );
    const code = `import { runNodeReleaseLogFollow } from ${JSON.stringify(followModule)};
import { createNodeReleaseObservationExporter } from ${JSON.stringify(exporterModule)};
process.exitCode = await runNodeReleaseLogFollow({ args: ['--raw'], stdin: ${JSON.stringify(JSON.stringify({ reference: source.reference, followMs: 1000, pollMs: 25 }))}, exporter: createNodeReleaseObservationExporter(${JSON.stringify({ catalogFile: source.catalogFile, stateRoot: source.nodeState, nodeId: 'test-node' })}) });`;
    const follower = spawnUnderTest([process.execPath, '-e', code], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5_000,
    });
    const reader = follower.stdout.getReader();
    const stderr = streamText(follower.stderr);
    try {
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(follower.exitCode).toBeNull();
      const started = performance.now();
      await resident.close();
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(follower.exitCode).toBeNull();
      while (!(await reader.read()).done) {}
      expect(await follower.exited).toBe(0);
      expect(await stderr).toBe('');
    } finally {
      reader.releaseLock();
      await stopProcessGroup(follower);
      await follower.exited;
      await resident.close();
    }
  }, 7_000);

  test('delivers real stdout and stderr before the build command finishes', async () => {
    const source = await fixture();
    const logPath = path.join(
      source.attemptsRoot,
      `${source.attempt.sha}-${source.attempt.attemptId}.log.jsonl`,
    );
    const log = new StageLog(logPath, ['secret-value'], {
      invocationId: source.attempt.invocationId ?? '',
      attemptId: source.attempt.attemptId,
      sha: source.attempt.sha,
    });
    activateStageLog(log);
    log.stageStarted('build', 'Build', 1);
    let commandFinished = false;
    /* The command ends once both of its lines were delivered, so a line that waits for its end never comes. */
    const delivered = path.join(source.root, 'both-lines-delivered');
    const command = runStageCommand({
      command: process.execPath,
      args: [
        '-e',
        `console.log('first-line'); await Bun.sleep(120); console.error('second-line'); while (!(await Bun.file(${JSON.stringify(delivered)}).exists())) await Bun.sleep(20)`,
      ],
      cwd: source.root,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    }).then(() => {
      commandFinished = true;
    });
    const received: Array<{ at: number; value: string; commandFinished: boolean }> = [];
    try {
      await runNodeReleaseLogFollow({
        args: ['--raw'],
        stdin: JSON.stringify({
          reference: source.reference,
          followMs: 2_000,
          pollMs: 25,
        }),
        exporter: source.exporter,
        write: (value) => {
          received.push({ at: Date.now(), value, commandFinished });
          const said = received.map((entry) => entry.value).join('\n');
          if (said.includes('"first-line"') && said.includes('"second-line"'))
            writeFileSync(delivered, '');
        },
      });
    } finally {
      writeFileSync(delivered, '');
    }
    const firstLive = received
      .map((entry) => ({ ...entry, parsed: JSON.parse(entry.value) }))
      .find((entry) =>
        entry.parsed.entries?.some(
          (line: { text: string }) => line.text === 'first-line',
        ),
      );
    expect(firstLive).toBeDefined();
    expect(firstLive?.commandFinished).toBeFalse();
    await command;
    await log.flush();
    const entries = received.flatMap((entry) => JSON.parse(entry.value).entries ?? []);
    expect(entries.find((entry) => entry.text === 'first-line')?.stream).toBe('stdout');
    expect(entries.find((entry) => entry.text === 'second-line')?.stream).toBe('stderr');
    const deliveries = received.flatMap((frame) =>
      (JSON.parse(frame.value).entries ?? [])
        .filter((entry: { type: string }) => entry.type === 'output')
        .map((entry: { timestamp: string; text: string }) => ({
          text: entry.text,
          latencyMs: frame.at - Date.parse(entry.timestamp),
          /* Every read of the log ends in a frame, so these are the reads that ended without the line. */
          readsWithoutIt: received.filter(
            (other) => other.at > Date.parse(entry.timestamp) && other.at < frame.at,
          ).length,
          commandFinished: frame.commandFinished,
        })),
    );
    expect(deliveries).toHaveLength(2);
    expect(Math.max(...deliveries.map((entry) => entry.latencyMs))).toBeLessThan(1_000);
    /*
     * A line may be written while a read is under way and then comes with the next one. How long a read
     * takes belongs to the load of the machine, so the reads are counted, not timed.
     */
    expect(Math.max(...deliveries.map((entry) => entry.readsWithoutIt))).toBeLessThan(3);
    expect(deliveries.every((entry) => entry.commandFinished === false)).toBeTrue();
  });

  test('emits the installed framed stream contract with an owner resume cursor', async () => {
    const source = await fixture();
    const log = new StageLog(
      path.join(
        source.attemptsRoot,
        `${source.attempt.sha}-${source.attempt.attemptId}.log.jsonl`,
      ),
      [],
    );
    log.stageStarted('build', 'Build', 1);
    const command = log.commandStarted('bun run build');
    log.output(command, 'framed-live-line\n', 'stderr');
    await log.flush();
    const frames: string[] = [];
    await runNodeReleaseLogFollow({
      args: [],
      stdin: JSON.stringify({ reference: source.reference, followMs: 0 }),
      exporter: source.exporter,
      write: (value) => frames.push(value),
    });
    const envelope = JSON.parse(frames[0] ?? '{}');
    expect(typeof envelope.cursor).toBe('string');
    expect(envelope.cursor).toMatch(/^nfc1_/);
    const payload = JSON.parse(envelope.data);
    expect(payload.entries).toContainEqual(
      expect.objectContaining({ text: 'framed-live-line', stream: 'stderr' }),
    );
    const resumed = await source.exporter.readLiveLog({
      reference: source.reference,
      after: envelope.cursor,
    });
    expect(resumed.status).toBe('waiting');
  });

  test('a log that is not there yet is waited for, and one that cannot be opened is unavailable', async () => {
    const source = await fixture();
    await source.exporter.reconcile();
    expect(
      await source.exporter.readLiveLog({ reference: source.reference }),
    ).toMatchObject({
      status: 'waiting',
    });

    /* A link that loops where the log belongs: opened without following it, which fails with ELOOP. */
    const logFile = path.join(
      source.attemptsRoot,
      `${source.attempt.sha}-${source.attempt.attemptId}.log.jsonl`,
    );
    await symlink(path.basename(logFile), logFile);
    const complaints = spyOn(console, 'error').mockImplementation(() => {});
    let unreadable: Awaited<ReturnType<typeof source.exporter.readLiveLog>>;
    let logged: string;
    try {
      unreadable = await source.exporter.readLiveLog({ reference: source.reference });
      logged = String(complaints.mock.calls[0]?.[0]);
    } finally {
      complaints.mockRestore();
    }
    expect(logged).toContain('cannot be opened');
    expect(unreadable).toMatchObject({
      status: 'unavailable',
      reason: 'source-unavailable',
    });
  });

  test('binds cursors to one owner-issued reference and refuses a foreign cursor', async () => {
    const first = await fixture();
    const second = await fixture();
    const log = new StageLog(
      path.join(
        first.attemptsRoot,
        `${first.attempt.sha}-${first.attempt.attemptId}.log.jsonl`,
      ),
      [],
    );
    log.stageStarted('build', 'Build', 1);
    const command = log.commandStarted('bun run build');
    log.output(command, 'one\n', 'stdout');
    await log.flush();
    await first.exporter.reconcile();
    const page = await first.exporter.readLiveLog({ reference: first.reference });
    if (!('nextCursor' in page) || !page.nextCursor) throw new Error('cursor missing');
    await second.exporter.reconcile();
    const denied = await second.exporter.readLiveLog({
      reference: second.reference,
      after: page.nextCursor,
    });
    expect(denied).toMatchObject({ status: 'gap', reason: 'cursor-expired' });
    const unknown = await first.exporter.readLiveLog({
      reference: `rlf1_${'A'.repeat(43)}`,
    });
    expect(unknown).toMatchObject({ status: 'denied', reason: 'unknown-reference' });
  });

  test('resumes from the same cursor after reader restart and drains a terminal run', async () => {
    const source = await fixture();
    const log = new StageLog(
      path.join(
        source.attemptsRoot,
        `${source.attempt.sha}-${source.attempt.attemptId}.log.jsonl`,
      ),
      [],
    );
    log.stageStarted('build', 'Build', 1);
    const command = log.commandStarted('bun run build');
    log.output(command, 'before-restart\n', 'stdout');
    await log.flush();
    await source.exporter.reconcile();
    const first = await source.exporter.readLiveLog({ reference: source.reference });
    if (!('nextCursor' in first) || !first.nextCursor) throw new Error('cursor missing');
    log.output(command, 'after-restart\n', 'stderr');
    log.commandFinished(command, 0);
    log.stageFinished('build', 10);
    await log.flush();
    const finishedAt = new Date().toISOString();
    const terminal = ReleaseAttemptSchema.parse({
      ...source.attempt,
      status: 'verified',
      finishedAt,
      transitionAt: finishedAt,
      transitionOrdinal: 2,
    });
    const stem = `${terminal.sha}-${terminal.attemptId}`;
    await writeReleaseAttempt(
      {
        latest: path.join(source.runtimeRoot, 'state/last-release-attempt.json'),
        archive: path.join(source.attemptsRoot, `${stem}.json`),
      },
      terminal,
    );
    await writeReleaseInvocationPointer(
      path.join(
        source.runtimeRoot,
        'state/runtime/invocations',
        `${terminal.invocationId}.json`,
      ),
      terminal,
    );
    const restarted = createNodeReleaseObservationExporter({
      catalogFile: source.catalogFile,
      stateRoot: source.nodeState,
      nodeId: 'test-node',
    });
    const resumed = await restarted.readLiveLog({
      reference: source.reference,
      after: first.nextCursor,
    });
    expect(resumed.status).toBe('ended');
    expect(
      'entries' in resumed ? resumed.entries.map((entry) => entry.text) : [],
    ).toContain('after-restart');
  });
});
