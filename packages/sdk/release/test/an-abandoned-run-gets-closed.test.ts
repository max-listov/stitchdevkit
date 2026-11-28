import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type AbandonedAttemptClosure,
  closeAbandonedAttempts,
  describeAbandonedAttempts,
} from '../src/engine/abandoned-attempt.ts';
import {
  clearActiveReleaseControl,
  writeActiveReleaseControl,
} from '../src/engine/control.ts';
import type { ReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';

/**
 * A run whose process stopped existing, and the only party able to say so.
 *
 * Observed on a live node: four `running` events in seventeen seconds, then
 * nothing. Nine minutes later the next run on the same deployment started and
 * reached `verified`, while the first was still reported as in flight — and
 * would have been forever, because the only writer of its terminal event was
 * the process that had gone. A reader of the lane could not tell a long stage
 * from a dead run, and saw two concurrent runs on one deployment, which is not
 * a state that exists.
 */
const tempRoot = temporaryRoots();

const OBSERVATION = {
  schemaVersion: 1,
  projectId: 'ceiling',
  deploymentId: 'primary',
  environment: 'production',
};

async function deployment(): Promise<ReleaseLayout> {
  const root = await tempRoot('devkit-abandoned-');
  const runtimeRoot = path.join(root, 'runtime');
  const stateRoot = path.join(runtimeRoot, 'state');
  const attemptsRoot = path.join(stateRoot, 'runtime', 'attempts');
  await mkdir(attemptsRoot, { recursive: true });
  const releasesRoot = path.join(runtimeRoot, 'releases');
  const releaseRoot = path.join(releasesRoot, 'a'.repeat(40));
  const layout: ReleaseLayout = {
    repositoryRoot: path.join(root, 'repository.git'),
    runtimeRoot,
    releasesRoot,
    stateRoot,
    environmentFile: path.join(root, 'environment'),
    environmentRead: true,
    currentLink: path.join(runtimeRoot, 'current'),
    releaseRoot,
    metadataPath: path.join(releaseRoot, '.release.json'),
    attemptReportPath: path.join(stateRoot, 'release-attempt.json'),
    attemptsRoot,
    invocationsRoot: path.join(stateRoot, 'runtime', 'invocations'),
    bootstrapSeedMarkerPath: path.join(stateRoot, 'seeded'),
    rehearsalReceiptPath: path.join(stateRoot, 'runtime', 'rehearsals', 'a.json'),
    runtimeStateRoot: path.join(stateRoot, 'runtime', 'releases', 'a'.repeat(40)),
    lifecycleReceiptPath: path.join(stateRoot, 'release-receipt.json'),
    gcIntentsRoot: path.join(stateRoot, 'runtime', 'gc', 'intents'),
    gcReceiptsRoot: path.join(stateRoot, 'runtime', 'gc', 'receipts'),
    gcTrashRoot: path.join(stateRoot, 'runtime', 'gc', 'trash'),
    gcIntentPath: path.join(stateRoot, 'runtime', 'gc', 'intents', 'a.json'),
    gcReceiptPath: path.join(stateRoot, 'runtime', 'gc', 'receipts', 'a.json'),
    environmentLink: path.join(runtimeRoot, 'environment'),
    projectStateDirectories: [],
  };
  return layout;
}

function attempt(input: {
  attemptId: string;
  invocationId?: string;
  sha: string;
  status: 'running' | 'verified';
  startedAt: string;
  transitionAt: string | null;
}) {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: input.attemptId,
    invocationId: input.invocationId ?? randomUUID(),
    observation: OBSERVATION,
    command: 'deploy',
    sha: input.sha,
    previousSha: null,
    currentSha: null,
    status: input.status,
    stage: 'build',
    startedAt: input.startedAt,
    finishedAt: input.status === 'running' ? null : input.transitionAt,
    transitionAt: input.transitionAt,
    transitionOrdinal: 3,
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

async function writeAttempt(
  layout: ReleaseLayout,
  record: ReturnType<typeof attempt>,
  alsoLatest = false,
): Promise<string> {
  const archive = path.join(
    layout.attemptsRoot,
    `${record.sha}-${record.attemptId}.json`,
  );
  await writeFile(archive, `${JSON.stringify(record, null, 2)}\n`);
  if (alsoLatest) {
    await writeFile(layout.attemptReportPath, `${JSON.stringify(record, null, 2)}\n`);
  }
  return archive;
}

async function writeControl(
  layout: ReleaseLayout,
  input: { attemptId: string; sha: string; pid: number; invocationId?: string },
): Promise<void> {
  const target = path.join(layout.stateRoot, 'runtime', 'control', 'active.json');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(
    target,
    `${JSON.stringify({
      schemaVersion: 1,
      attemptId: input.attemptId,
      sha: input.sha,
      command: 'deploy',
      stage: 'build',
      pid: input.pid,
      transportRunId: null,
      invocationId: input.invocationId,
      startedAt: '2026-08-26T02:52:53.111Z',
      updatedAt: '2026-08-26T02:53:10.570Z',
    })}\n`,
  );
}

/** A pid that certainly names nothing: the kernel maximum plus one. */
const DEAD_PID = 4_194_305;

async function readArchived(archive: string) {
  return ReleaseAttemptSchema.parse(JSON.parse(await readFile(archive, 'utf8')));
}

async function states(layout: ReleaseLayout): Promise<string[]> {
  const page = await readObservationJournal({ runtimeRoot: layout.runtimeRoot });
  if (page.status !== 'ok') throw new Error(`Journal unreadable: ${page.status}`);
  return page.records.map(
    (record) => z.object({ state: z.string() }).parse(record.payload).state,
  );
}

describe('an abandoned run gets closed', () => {
  test('the next run closes a run whose process no longer exists', async () => {
    const layout = await deployment();
    const dead = randomUUID();
    const archive = await writeAttempt(
      layout,
      attempt({
        attemptId: dead,
        sha: 'a'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
      true,
    );
    await writeControl(layout, { attemptId: dead, sha: 'a'.repeat(40), pid: DEAD_PID });

    const closures = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
      now: () => new Date('2026-08-26T03:25:00.000Z'),
    });
    expect(closures.map((closure) => closure.attemptId)).toEqual([dead]);
    expect(closures[0]?.published).toBe(true);

    const closed = await readArchived(archive);
    expect(closed.status).toBe('abandoned');
    expect(closed.abandonment).toEqual({
      reason: 'process-gone',
      lastTrustworthyAt: '2026-08-26T02:53:10.570Z',
      observedAt: '2026-08-26T03:25:00.000Z',
    });
    /* The latest pointer named this run, so it stops calling it in flight too. */
    const latest = await readArchived(layout.attemptReportPath);
    expect(latest.status).toBe('abandoned');
  });

  test('the terminal event carries the last trustworthy moment, not the closing', async () => {
    const layout = await deployment();
    const dead = randomUUID();
    await writeAttempt(
      layout,
      attempt({
        attemptId: dead,
        sha: 'b'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    );
    await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
      now: () => new Date('2026-08-26T03:25:00.000Z'),
    });
    const page = await readObservationJournal({ runtimeRoot: layout.runtimeRoot });
    if (page.status !== 'ok') throw new Error('Journal unreadable');
    const record = page.records[0];
    expect(record?.occurredAt).toBe('2026-08-26T02:53:10.570Z');
    const payload = z
      .object({
        state: z.string(),
        abandonment: z.object({ reason: z.string(), observedAt: z.string() }),
      })
      .parse(record?.payload);
    expect(payload.state).toBe('abandoned');
    expect(payload.abandonment.reason).toBe('process-gone');
    /*
     * Both moments, and not one of them twice: the duration is measured to the
     * last sign of life, and the reader still learns when anybody found out.
     */
    expect(payload.abandonment.observedAt).toBe('2026-08-26T03:25:00.000Z');
  });

  test('a run whose process is alive is left exactly alone', async () => {
    const layout = await deployment();
    const live = randomUUID();
    const archive = await writeAttempt(
      layout,
      attempt({
        attemptId: live,
        sha: 'c'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    );
    await writeControl(layout, {
      attemptId: live,
      sha: 'c'.repeat(40),
      pid: process.pid,
    });
    const closures = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
    });
    expect(closures).toEqual([]);
    expect((await readArchived(archive)).status).toBe('running');
    expect(await states(layout)).toEqual([]);
  });

  test('the run doing the closing never closes itself', async () => {
    const layout = await deployment();
    const mine = randomUUID();
    const archive = await writeAttempt(
      layout,
      attempt({
        attemptId: mine,
        sha: 'd'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: null,
      }),
    );
    const closures = await closeAbandonedAttempts({ layout, currentAttemptId: mine });
    expect(closures).toEqual([]);
    expect((await readArchived(archive)).status).toBe('running');
  });

  test('a settled run is not reopened to be closed again', async () => {
    const layout = await deployment();
    const done = randomUUID();
    const archive = await writeAttempt(
      layout,
      attempt({
        attemptId: done,
        sha: 'e'.repeat(40),
        status: 'verified',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    );
    expect(
      await closeAbandonedAttempts({ layout, currentAttemptId: randomUUID() }),
    ).toEqual([]);
    expect((await readArchived(archive)).status).toBe('verified');
  });

  test('closing twice publishes one event and stays terminal', async () => {
    const layout = await deployment();
    const dead = randomUUID();
    await writeAttempt(
      layout,
      attempt({
        attemptId: dead,
        sha: 'f'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    );
    const first = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
      now: () => new Date('2026-08-26T03:25:00.000Z'),
    });
    const second = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
      now: () => new Date('2026-08-26T04:00:00.000Z'),
    });
    expect(first).toHaveLength(1);
    /* The second run finds nothing left open, so it says nothing. */
    expect(second).toEqual([]);
    expect(await states(layout)).toEqual(['abandoned']);
  });

  test('every stalled run on the deployment is closed, not only the last', async () => {
    const layout = await deployment();
    const first = randomUUID();
    const second = randomUUID();
    await writeAttempt(
      layout,
      attempt({
        attemptId: first,
        sha: '1'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T01:00:00.000Z',
        transitionAt: '2026-08-26T01:00:17.000Z',
      }),
    );
    await writeAttempt(
      layout,
      attempt({
        attemptId: second,
        sha: '2'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:00:00.000Z',
        transitionAt: '2026-08-26T02:00:17.000Z',
      }),
    );
    /* `active.json` names only the newest; the older one is why a scan exists. */
    await writeControl(layout, {
      attemptId: second,
      sha: '2'.repeat(40),
      pid: DEAD_PID,
    });
    const closures = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
    });
    expect(new Set(closures.map((closure) => closure.attemptId))).toEqual(
      new Set([first, second]),
    );
    expect(await states(layout)).toEqual(['abandoned', 'abandoned']);
  });

  test('a corrupt or unreadable attempt never stops the run that found it', async () => {
    const layout = await deployment();
    await writeFile(path.join(layout.attemptsRoot, 'not-json.json'), '{oops');
    await writeFile(path.join(layout.attemptsRoot, 'ignored.txt'), 'not an attempt');
    const dead = randomUUID();
    await writeAttempt(
      layout,
      attempt({
        attemptId: dead,
        sha: '3'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    );
    const closures = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
    });
    expect(closures.map((closure) => closure.attemptId)).toEqual([dead]);
  });

  test('a run that never recorded a transition is dated from its start', async () => {
    const layout = await deployment();
    const dead = randomUUID();
    const archive = await writeAttempt(
      layout,
      attempt({
        attemptId: dead,
        sha: '4'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: null,
      }),
    );
    await closeAbandonedAttempts({ layout, currentAttemptId: randomUUID() });
    const closed = await readArchived(archive);
    expect(closed.finishedAt).toBe('2026-08-26T02:52:53.111Z');
    expect(closed.abandonment?.lastTrustworthyAt).toBe('2026-08-26T02:52:53.111Z');
  });

  test('the terminal event is a different event from the running one it replaces', async () => {
    const running = attempt({
      attemptId: randomUUID(),
      sha: '5'.repeat(40),
      status: 'running',
      startedAt: '2026-08-26T02:52:53.111Z',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    const runningEvent = projectLifecycleEventFromAttempt(running);
    const abandonedEvent = projectLifecycleEventFromAttempt(
      ReleaseAttemptSchema.parse({
        ...running,
        status: 'abandoned',
        finishedAt: '2026-08-26T02:53:10.570Z',
        abandonment: {
          reason: 'process-gone',
          lastTrustworthyAt: '2026-08-26T02:53:10.570Z',
          observedAt: '2026-08-26T03:25:00.000Z',
        },
      }),
    );
    /* Same id would mean the journal deduplicates the closure away. */
    expect(runningEvent?.eventId).not.toBe(abandonedEvent?.eventId);
    expect(runningEvent?.occurredAt).toBe(abandonedEvent?.occurredAt);
  });

  test('the operator line names how many and which', () => {
    expect(describeAbandonedAttempts([])).toBe(null);
    const closures: AbandonedAttemptClosure[] = [
      {
        attemptId: '9c834b4a-0000-4000-8000-000000000000',
        sha: '6'.repeat(40),
        stage: 'build',
        lastTrustworthyAt: '2026-08-26T02:53:10.570Z',
        published: true,
      },
    ];
    const line = describeAbandonedAttempts(closures);
    expect(line).toContain('9c834b4a');
    expect(line).toContain('build');
    expect(line).toContain('1 abandoned run ');
  });
});

/*
 * Which run is live is read from `active.json`. A control file that is not there says nobody
 * is; one that is there and cannot be read says nothing, and closing a live run's record as
 * abandoned on that silence is a false statement about a run that is still working.
 */
describe('a control file that cannot be read does not decide which run is live', () => {
  const quiet = async <T>(
    action: () => Promise<T>,
  ): Promise<{ result: T; logged: string[] }> => {
    const spy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await action();
      return { result, logged: spy.mock.calls.map((call) => call.map(String).join(' ')) };
    } finally {
      spy.mockRestore();
    }
  };

  async function runningAttempt(layout: ReleaseLayout) {
    const id = randomUUID();
    const archive = await writeAttempt(
      layout,
      attempt({
        attemptId: id,
        sha: 'd'.repeat(40),
        status: 'running',
        startedAt: '2026-08-26T02:52:53.111Z',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    );
    return { id, archive };
  }

  test('an unreadable control closes nothing and says why', async () => {
    const layout = await deployment();
    const { archive } = await runningAttempt(layout);
    /* A directory where the file belongs: the read fails with EISDIR for every user. */
    await mkdir(path.join(layout.stateRoot, 'runtime', 'control', 'active.json'), {
      recursive: true,
    });
    const { result, logged } = await quiet(() =>
      closeAbandonedAttempts({
        layout,
        currentAttemptId: randomUUID(),
        now: () => new Date('2026-08-26T03:25:00.000Z'),
      }),
    );
    expect(result).toEqual([]);
    expect(logged.join('\n')).toContain('Abandoned attempts were not examined');
    expect((await readArchived(archive)).status).toBe('running');
  });

  test('the same attempt with no control at all is closed', async () => {
    const layout = await deployment();
    const { id, archive } = await runningAttempt(layout);
    const closures = await closeAbandonedAttempts({
      layout,
      currentAttemptId: randomUUID(),
      now: () => new Date('2026-08-26T03:25:00.000Z'),
    });
    expect(closures.map((closure) => closure.attemptId)).toEqual([id]);
    expect((await readArchived(archive)).status).toBe('abandoned');
  });

  test('concluding a run clears its own control, leaves one it cannot read, and logs that', async () => {
    const layout = await deployment();
    const control = await writeActiveReleaseControl(layout, {
      attemptId: randomUUID(),
      sha: 'e'.repeat(40),
      command: 'deploy',
      stage: 'build',
      pid: process.pid,
      transportRunId: null,
      invocationId: null,
      startedAt: '2026-08-26T02:52:53.111Z',
    });
    const file = path.join(layout.stateRoot, 'runtime', 'control', 'active.json');
    expect(await readFile(file, 'utf8')).toContain(control.attemptId);
    await clearActiveReleaseControl(layout, control);
    await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await mkdir(file);
    const { logged } = await quiet(() => clearActiveReleaseControl(layout, control));
    expect(logged.join('\n')).toContain('could not be read');
    expect(logged.join('\n')).toContain('EISDIR');
  });
});
