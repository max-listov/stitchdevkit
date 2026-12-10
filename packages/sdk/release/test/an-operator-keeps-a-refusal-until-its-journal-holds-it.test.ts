import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../src/contract/observation.ts';
import { recordDeploymentLayout } from '../src/deployment/running-layout.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import type { ReleaseAttemptFinishedEvent } from '../src/progress/progress-contract.ts';
import { projectLifecycleEventFromOperatorOutcome } from '../src/release/lifecycle-events.ts';
import type { ReleaseCommandResult } from '../src/release/result-schema.ts';
import { runDeployCli } from '../src/runner/deploy.ts';
import {
  OPERATOR_OUTCOME_DELIVERY_BUDGET_MS,
  operatorOutcomeJournal,
} from '../src/transports/operator-outcome-journal.ts';
import {
  operatorOutcomeQueueDirectory,
  queueOperatorOutcome,
  readPendingOperatorOutcomes,
} from '../src/transports/operator-outcome-queue.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';
import { refusedOperatorOutcome } from './fixtures/operator-outcome.ts';

function observationOf(fixture: LoopbackDeployFixture): ReleaseObservationIdentity {
  const identity = resolveReleaseObservationIdentity(fixture.config.project);
  if (!identity) throw new Error('the fixture is observed');
  return identity;
}

/** The node serves a release: the link the operator reads to learn which, and nothing else. */
async function serving(fixture: LoopbackDeployFixture): Promise<void> {
  const release = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  await mkdir(release, { recursive: true });
  /* What the engine records of every release it makes: the node reads its facts from it. */
  await recordDeploymentLayout({
    runtimeRoot: fixture.runtimeRoot,
    repositoryRoot: fixture.config.project.repositoryRoot,
    environmentFile: fixture.config.project.environmentFile,
  });
  await symlink(release, path.join(fixture.runtimeRoot, 'current'));
}

/** An `ssh` that cannot reach the node, the way OpenSSH says so. */
async function unreachableSsh(fixture: LoopbackDeployFixture): Promise<string> {
  const file = path.join(fixture.root, 'unreachable-ssh');
  await writeFile(
    file,
    "#!/usr/bin/env bash\necho 'ssh: connect to host loopback-host port 22: Connection refused' >&2\nexit 255\n",
  );
  await chmod(file, 0o755);
  return file;
}

async function recordsOf(fixture: LoopbackDeployFixture) {
  const page = await readObservationJournal({
    runtimeRoot: fixture.runtimeRoot,
    limit: 500,
  });
  if (page.status !== 'ok') throw new Error(`journal ${page.status}`);
  return page.records;
}

async function queueOf(fixture: LoopbackDeployFixture) {
  return readPendingOperatorOutcomes(
    await operatorOutcomeQueueDirectory(fixture.projectRoot),
  );
}

describe('an operator recording a refused release', () => {
  test('keeps it while the node cannot be reached, and the next release delivers it once, with its own time', async () => {
    const fixture = await createLoopbackDeployFixture({ observed: true });
    await serving(fixture);
    const { result, finished } = await refusedOperatorOutcome({
      root: fixture.root,
      observation: observationOf(fixture),
    });
    const said: string[] = [];
    const cut = operatorOutcomeJournal({
      config: fixture.config,
      mode: 'direct',
      executables: { ...fixture.executables, ssh: await unreachableSsh(fixture) },
      write: (line) => said.push(line),
    });
    const recorded = await cut.record(result, finished);
    /* The verdict is the one the release reached; only the journal's part is added to it. */
    const { journalRecord, ...verdict } = recorded;
    expect(verdict).toEqual(result);
    expect(journalRecord).toMatchObject({
      status: 'failed',
      detail: expect.stringMatching(
        /^release-journal-undelivered: .*Connection refused.*stays queued in this checkout/s,
      ),
    });
    expect((await queueOf(fixture)).map((outcome) => outcome.event.invocationId)).toEqual(
      [finished.invocationId],
    );
    expect(await recordsOf(fixture)).toHaveLength(0);

    const reached = operatorOutcomeJournal({
      config: fixture.config,
      mode: 'direct',
      executables: fixture.executables,
      write: (line) => said.push(line),
    });
    const started = performance.now();
    await reached.catchUp();
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(OPERATOR_OUTCOME_DELIVERY_BUDGET_MS);
    expect(said).toEqual(['→ release journal: recorded 1 earlier refused release(s)']);
    const records = await recordsOf(fixture);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      invocationId: result.invocationId,
      occurredAt: result.finishedAt,
      attemptId: null,
      payload: { phase: 'operator', operatorOutcome: { seq: finished.seq } },
    });
    expect(await queueOf(fixture)).toHaveLength(0);

    /* Delivered again — a run that lost the node's answer — it is the same record, not a second one. */
    const event = projectLifecycleEventFromOperatorOutcome({ result, finished });
    if (!event) throw new Error('the refusal is an operator outcome');
    await queueOperatorOutcome({
      directory: await operatorOutcomeQueueDirectory(fixture.projectRoot),
      event,
    });
    await reached.catchUp();
    expect(await recordsOf(fixture)).toHaveLength(1);
    expect(await queueOf(fixture)).toHaveLength(0);
    /* Nothing owed, nothing said and nothing sent. */
    said.length = 0;
    await reached.catchUp();
    expect(said).toEqual([]);
  }, 180_000);

  test('a node that does not answer within the budget leaves the outcome queued and says so', async () => {
    const fixture = await createLoopbackDeployFixture({ observed: true });
    const hanging = path.join(fixture.root, 'hanging-ssh');
    await writeFile(hanging, '#!/usr/bin/env bash\nexec sleep 60\n');
    await chmod(hanging, 0o755);
    const { result, finished } = await refusedOperatorOutcome({
      root: fixture.root,
      observation: observationOf(fixture),
    });
    const started = performance.now();
    const recorded = await operatorOutcomeJournal({
      config: fixture.config,
      mode: 'direct',
      budgetMs: 300,
      executables: { ...fixture.executables, ssh: hanging },
      write: () => {},
    }).record(result, finished);
    /* The budget ends the delivery, not the ssh that hangs for a minute. */
    expect(performance.now() - started).toBeLessThan(30_000);
    expect(recorded.journalRecord).toEqual({
      status: 'failed',
      detail:
        'release-journal-budget-exceeded: the node did not take the record within 0 s; it stays queued in this checkout and the next release delivers it',
    });
    expect(await queueOf(fixture)).toHaveLength(1);
  }, 120_000);

  test("waits for the deployment's first release when the node serves none yet", async () => {
    const fixture = await createLoopbackDeployFixture({ observed: true });
    const { result, finished } = await refusedOperatorOutcome({
      root: fixture.root,
      observation: observationOf(fixture),
    });
    const said: string[] = [];
    const journal = operatorOutcomeJournal({
      config: fixture.config,
      mode: 'direct',
      executables: fixture.executables,
      write: (line) => said.push(line),
    });
    const recorded = await journal.record(result, finished);
    expect(recorded.journalRecord).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('production is empty'),
    });
    expect(await queueOf(fixture)).toHaveLength(1);
    await serving(fixture);
    await journal.catchUp();
    expect((await recordsOf(fixture)).map((record) => record.invocationId)).toEqual([
      finished.invocationId,
    ]);
    expect(await queueOf(fixture)).toHaveLength(0);
  }, 180_000);

  test('records nothing for a deployment nobody observes or a transport that never reaches the node', async () => {
    const unobserved = await createLoopbackDeployFixture();
    /* Every runner-driven fixture names its deployment; this case is the project that names none. */
    const { deployment: _named, ...undeclared } = unobserved.config.project;
    const refusal = await refusedOperatorOutcome({
      root: unobserved.root,
      observation: null,
    });
    expect(
      (
        await operatorOutcomeJournal({
          config: { ...unobserved.config, project: undeclared },
          mode: 'direct',
        }).record(refusal.result, refusal.finished)
      ).journalRecord,
    ).toEqual({ status: 'not-declared', detail: null });
    expect(await queueOf(unobserved)).toHaveLength(0);

    const observed = await createLoopbackDeployFixture({ observed: true });
    const dispatched = await refusedOperatorOutcome({
      root: observed.root,
      observation: observationOf(observed),
      transport: 'actions',
    });
    expect(
      (
        await operatorOutcomeJournal({ config: observed.config, mode: 'actions' }).record(
          dispatched.result,
          dispatched.finished,
        )
      ).journalRecord,
    ).toEqual({
      status: 'not-declared',
      detail:
        'this transport hands the release to a hosted run and never reaches the node',
    });
    expect(await queueOf(observed)).toHaveLength(0);
  }, 120_000);

  test('leaves every other ending to the node: a release, a no-op, a refusal the node made', async () => {
    const fixture = await createLoopbackDeployFixture({ observed: true });
    const { result, finished } = await refusedOperatorOutcome({
      root: fixture.root,
      observation: observationOf(fixture),
    });
    const journal = operatorOutcomeJournal({ config: fixture.config, mode: 'local' });
    const released: ReleaseCommandResult = {
      ...result,
      status: 'succeeded',
      failure: null,
    };
    const noOp: ReleaseCommandResult = { ...result, status: 'no-op', failure: null };
    const endings: Array<[ReleaseCommandResult, ReleaseAttemptFinishedEvent['outcome']]> =
      [
        [released, 'released'],
        [noOp, 'no-op'],
        [result, 'refused-before-mutation'],
        [result, 'unknown'],
      ];
    for (const [ending, outcome] of endings) {
      const other = { ...finished, outcome };
      expect(await journal.record(ending, other)).toBe(ending);
    }
    expect(await journal.record(result, null)).toBe(result);
    expect(await queueOf(fixture)).toHaveLength(0);
    expect(await recordsOf(fixture)).toHaveLength(0);
  }, 120_000);

  test('keeps at most fifty undelivered outcomes and names the one it drops', async () => {
    const fixture = await createLoopbackDeployFixture({ observed: true });
    const observation = observationOf(fixture);
    const directory = await operatorOutcomeQueueDirectory(fixture.projectRoot);
    const owed: string[] = [];
    for (let index = 0; index < 50; index += 1) {
      const { result, finished } = await refusedOperatorOutcome({
        root: fixture.root,
        observation,
      });
      const event = projectLifecycleEventFromOperatorOutcome({ result, finished });
      if (!event) throw new Error('the refusal is an operator outcome');
      const second = String(index).padStart(2, '0');
      await queueOperatorOutcome({
        directory,
        event: { ...event, occurredAt: `2026-11-01T00:00:${second}.000Z` },
      });
      owed.push(event.invocationId);
    }
    const latest = await refusedOperatorOutcome({ root: fixture.root, observation });
    const said: string[] = [];
    const recorded = await operatorOutcomeJournal({
      config: fixture.config,
      mode: 'local',
      write: (line) => said.push(line),
    }).record(latest.result, latest.finished);
    expect(recorded.journalRecord?.status).toBe('delivered');
    expect(said).toEqual([
      `⚠ release journal: dropped the oldest undelivered outcome ${owed[0]} (2026-11-01T00:00:00.000Z); its deployment's journal will not hold it`,
    ]);
    const records = await recordsOf(fixture);
    expect(records.map((record) => record.invocationId)).toEqual([
      ...owed.slice(1),
      latest.finished.invocationId,
    ]);
    expect(await queueOf(fixture)).toHaveLength(0);
  }, 120_000);

  test('a local deploy refused before production writes its journal on the machine it runs on', async () => {
    const fixture = await createLoopbackDeployFixture({ observed: true });
    /* A release configuration the checkout has not committed is refused before anything is planned. */
    const runner = path.join(fixture.projectRoot, 'scripts/runner.ts');
    await writeFile(runner, `${await readFile(runner, 'utf8')}// uncommitted\n`);
    const invocationId = randomUUID();
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const refused = await runDeployCli(fixture.config, [
      '--local',
      '--json',
      '--invocation-id',
      invocationId,
    ]).finally(() => {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = 0;
    });
    expect(refused).toMatchObject({
      status: 'failed',
      journalRecord: { status: 'delivered', detail: 'v1-00000000000000000001' },
    });
    expect(await recordsOf(fixture)).toEqual([
      expect.objectContaining({
        invocationId,
        attemptId: null,
        occurredAt: refused?.finishedAt,
        payload: expect.objectContaining({
          phase: 'operator',
          operatorOutcome: expect.objectContaining({
            outcome: 'refused-before-production',
            stoppedAt: expect.objectContaining({ phase: 'plan' }),
          }),
        }),
      }),
    ]);
  }, 180_000);
});
