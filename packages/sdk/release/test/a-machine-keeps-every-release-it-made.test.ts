import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ObservationEventInput } from '../src/node/observation/observation-event-input.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import type { NodeRelease, TransferredRelease } from '../src/release-history/contract.ts';
import {
  createReleaseHistoryFollower,
  type FollowedDeployment,
  followDeploymentReleases,
  followingAloud,
} from '../src/release-history/follow.ts';
import { readNodeRelease, readNodeReleases } from '../src/release-history/read.ts';
import {
  acceptTransferredReleases,
  parseTransferredReleases,
} from '../src/release-history/transfer.ts';

const tempRoot = temporaryRoots();
const SHA = 'a'.repeat(40);
const at = (minute: number, day = 10): string =>
  new Date(Date.UTC(2026, 9, day, 9, minute)).toISOString();

const DEPLOYMENT = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'shop-web',
  environment: 'production',
} as const;
const PACKAGE = {
  schemaVersion: 1,
  kind: 'publication',
  projectId: 'kit',
  registry: 'npm',
  packageName: 'kit',
} as const;

const event = (
  id: string,
  occurredAt: string,
  payload: Record<string, unknown>,
  more: Partial<ObservationEventInput> = {},
): ObservationEventInput => ({
  eventId: crypto.randomUUID(),
  eventType: 'release.lifecycle/v1',
  occurredAt,
  observation: DEPLOYMENT,
  invocationId: id,
  attemptId: null,
  sha: SHA,
  payload,
  ...more,
});

interface Machine {
  readonly root: string;
  readonly publications: string;
  readonly deployment: FollowedDeployment;
  readonly said: string[];
  follow(): Promise<number>;
}

async function machine(): Promise<Machine> {
  const base = await tempRoot('release-history-');
  const deployment = { identity: DEPLOYMENT, runtimeRoot: path.join(base, 'shop') };
  const publications = path.join(base, 'publications');
  await Promise.all([mkdir(deployment.runtimeRoot), mkdir(publications)]);
  const root = path.join(base, 'release-history');
  const said: string[] = [];
  const follower = createReleaseHistoryFollower({
    root,
    publicationRoot: publications,
    deployments: () => Promise.resolve([deployment]),
    report: (line) => said.push(line),
    now: () => new Date(at(0, 11)),
  });
  return { root, publications, deployment, said, follow: () => follower.follow() };
}

const only = (releases: readonly NodeRelease[]): NodeRelease => {
  const [release] = releases;
  if (release === undefined || releases.length !== 1)
    throw new Error(`expected one release, got ${releases.length}`);
  return release;
};

test('a failed deployment is kept with its reason after its journal and its attempt are gone', async () => {
  const { root, deployment, follow } = await machine();
  const id = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const attempts = path.join(deployment.runtimeRoot, 'state/runtime/attempts');
  await mkdir(attempts, { recursive: true });
  await writeFile(
    path.join(attempts, `${SHA}-${attemptId}.json`),
    JSON.stringify({
      failureDetail: 'the page answered 502',
      availability: { status: 'measured', interruptionMs: 7_000, sampleCount: 9 },
      stages: [{ id: 'activate', durationMs: 4_000 }],
    }),
  );
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(id, at(1), {
      state: 'running',
      operatorStage: 'gates',
      productRelease: { release: { version: '1.4.0' } },
      actor: { kind: 'human', name: 'Release Owner' },
      releaseContent: {
        units: [
          {
            unit: { id: 'web' },
            version: '1.4.0',
            summary: 'Orders open faster',
            notes: { status: 'declared', text: '### Added\n- one page' },
          },
        ],
      },
      releaseIntent: {
        status: 'bound',
        declaration: {
          purpose: { status: 'declared', text: 'Faster orders' },
          workItems: {
            status: 'declared',
            items: [{ repositoryId: 'example/shop', workItemId: 'orders' }],
          },
        },
      },
    }),
  );
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(
      id,
      at(3),
      {
        state: 'failed',
        productionStage: 'verify',
        actor: { kind: 'unknown' },
        recovery: 'manual-required',
        recoveryReasons: ['rollback-incomplete'],
        migrations: { status: 'not-measured', reason: 'migration-outcome-unknown' },
      },
      { attemptId },
    ),
  );
  expect(await follow()).toBe(2);
  await rm(deployment.runtimeRoot, { recursive: true });
  expect(await follow()).toBe(0);

  const release = only(await readNodeRelease(id, root));
  expect(release).toMatchObject({
    kind: 'deployment',
    version: '1.4.0',
    outcome: 'failed',
    stage: 'verify',
    reason: 'the page answered 502',
    actor: { kind: 'human', name: 'Release Owner' },
    startedAt: at(1),
    finishedAt: at(3),
    durationMs: 120_000,
    availability: { status: 'measured', interruptionMs: 7_000 },
    recovery: { state: 'manual-required', reasons: ['rollback-incomplete'] },
    migrations: {
      status: 'not-measured',
      count: null,
      names: [],
      reason: 'migration-outcome-unknown',
    },
    timing: null,
    purpose: 'Faster orders',
    contents: [
      { unit: 'web', summary: 'Orders open faster', notes: '### Added\n- one page' },
    ],
    workItems: [{ repositoryId: 'example/shop', workItemId: 'orders' }],
    node: null,
    transferred: null,
  });
  expect(release.stages).toEqual([
    { name: 'gates', state: 'passed', durationMs: null },
    { name: 'verify', state: 'failed', durationMs: null },
    { name: 'activate', state: 'passed', durationMs: 4_000 },
  ]);
  expect((await readNodeReleases({}, root)).releases[0]?.summary).toBe(
    'Orders open faster',
  );
});

test('what a release measured stands in its record: the interruption, the migrations and where the time went', async () => {
  const { root, deployment, publications, follow } = await machine();
  const [deployed, published] = [crypto.randomUUID(), crypto.randomUUID()];
  const timing = {
    scope: 'full-pipeline',
    gateMs: 60_000,
    buildMs: null,
    publishMs: null,
    deployMs: 9_000,
    totalMs: 70_000,
  };
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(
      deployed,
      at(1),
      {
        availability: { status: 'measured', interruptionMs: 0 },
        migrations: { status: 'applied', count: 2, names: ['one', 'two'] },
        timing,
      },
      { eventType: 'release.verified/v4' },
    ),
  );
  const stages: [string, string, number][] = [
    ['gates', 'running', 300],
    ['assemble', 'running', 20],
    ['npm', 'verified', 5],
  ];
  for (const [index, [stage, state, durationMs]] of stages.entries())
    await appendObservationEvent(
      publications,
      event(
        published,
        at(index + 2),
        {
          state,
          stage,
          durationMs,
          plannedStages: stages.map(([name]) => name),
          cwd: '/srv/checkouts/kit',
        },
        { eventType: 'release.publication/v1', observation: PACKAGE },
      ),
    );
  await follow();
  expect(only(await readNodeRelease(deployed, root))).toMatchObject({
    availability: { status: 'measured', interruptionMs: 0 },
    migrations: { status: 'applied', count: 2, names: ['one', 'two'], reason: null },
    timing,
    recovery: null,
    commitSubject: null,
    cwd: null,
  });
  expect(only(await readNodeRelease(published, root))).toMatchObject({
    availability: null,
    migrations: null,
    cwd: '/srv/checkouts/kit',
    timing: { gateMs: 300, buildMs: 20, publishMs: 5, deployMs: null, totalMs: 325 },
  });
  const publishedSummary = (await readNodeReleases({ kind: 'publication' }, root))
    .releases[0];
  expect(publishedSummary?.cwd).toBe('/srv/checkouts/kit');
});

test('a field this version cannot read costs the release that field and nothing else', async () => {
  const { root, deployment, publications, follow } = await machine();
  const [deployed, published] = [crypto.randomUUID(), crypto.randomUUID()];
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(deployed, at(1), {
      state: 'a-later-word',
      releaseContent: { units: 'later' },
      migrations: { status: 'a-later-word' },
      recovery: 'a-later-word',
    }),
  );
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(
      deployed,
      at(2),
      { previousSha: 'b'.repeat(40) },
      { eventType: 'release.verified/v9' },
    ),
  );
  await appendObservationEvent(
    publications,
    event(
      published,
      at(3),
      {
        state: 'failed',
        stage: 'npm',
        version: '2.0.0',
        tag: 'v2.0.0',
        detail: 'no token',
        durationMs: 5,
      },
      { eventType: 'release.publication/v1', observation: PACKAGE },
    ),
  );
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(crypto.randomUUID(), at(4), {}, { eventType: 'application.note/v1' }),
  );
  await follow();
  expect(only(await readNodeRelease(deployed, root))).toMatchObject({
    outcome: 'verified',
    previousSha: 'b'.repeat(40),
    contents: [],
    migrations: null,
    recovery: null,
  });
  expect(only(await readNodeRelease(published, root))).toMatchObject({
    kind: 'publication',
    reason: 'no token',
    tag: 'v2.0.0',
    stages: [{ name: 'npm', state: 'failed', durationMs: 5 }],
  });
  expect((await readNodeReleases({}, root)).total).toBe(2);
});

test('a list counts every release that answers, a page at a time, and says since when nothing is missing', async () => {
  const { root, deployment, follow } = await machine();
  expect(await readNodeReleases({}, root)).toMatchObject({
    total: 0,
    completeSince: null,
  });
  for (let minute = 1; minute <= 5; minute += 1)
    await appendObservationEvent(
      deployment.runtimeRoot,
      event(crypto.randomUUID(), at(minute), {
        state: minute % 2 === 0 ? 'failed' : 'verified',
      }),
    );
  await follow();
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await readNodeReleases({ limit: 2, cursor }, root);
    expect(page).toMatchObject({
      total: 5,
      oldestAt: at(1),
      completeSince: at(0, 11),
    });
    seen.push(...page.releases.map(({ startedAt }) => startedAt));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  expect(seen).toEqual([5, 4, 3, 2, 1].map((minute) => at(minute)));

  const total = async (question: Parameters<typeof readNodeReleases>[0]) =>
    (await readNodeReleases(question, root)).total;
  expect(await total({ outcomes: ['failed'] })).toBe(2);
  expect(await total({ outcomes: ['failed', 'verified'] })).toBe(5);
  expect(await total({ project: 'shop', kind: 'deployment' })).toBe(5);
  expect(await total({ project: 'other' })).toBe(0);
  expect(await total({ since: at(2), until: at(4) })).toBe(2);
  await expect(readNodeReleases({ cursor: 'rhc1_not-one' }, root)).rejects.toThrow(
    'release-history-cursor-invalid',
  );
});

test('records pruned before they were read move the date the history is complete from', async () => {
  const { root, deployment, said, follow } = await machine();
  const deploy = (minute: number) =>
    appendObservationEvent(
      deployment.runtimeRoot,
      event(crypto.randomUUID(), at(minute), { state: 'verified' }),
    );
  const compact = (retain: number) =>
    compactObservationJournal({ runtimeRoot: deployment.runtimeRoot, retain });
  /* A day later: what the history says of itself then is told from what it said at its start. */
  const later = createReleaseHistoryFollower({
    root,
    deployments: () => Promise.resolve([deployment]),
    report: (line) => said.push(line),
    now: () => new Date(at(0, 12)),
  });
  const started = async () => {
    const { releases, completeSince } = await readNodeReleases({}, root);
    return {
      minutes: releases.map((it) => new Date(it.startedAt).getMinutes()),
      completeSince,
    };
  };
  await deploy(1);
  await deploy(2);
  await follow();
  /* Pruned exactly as far as it was read: nothing is missing. */
  await compact(0);
  await deploy(3);
  await later.follow();
  expect(await started()).toEqual({ minutes: [3, 2, 1], completeSince: at(0, 11) });
  expect(said).toEqual([]);

  await deploy(4);
  await deploy(5);
  await compact(1);
  await later.follow();
  expect(await started()).toEqual({ minutes: [5, 3, 2, 1], completeSince: at(0, 12) });
  expect(said).toEqual([expect.stringContaining('release-history-gap: ')]);
});

test('a journal begun again is read from its start', async () => {
  const { root, deployment, follow } = await machine();
  for (const minute of [1, 2, 3])
    await appendObservationEvent(
      deployment.runtimeRoot,
      event(crypto.randomUUID(), at(minute), { state: 'verified' }),
    );
  await follow();
  await rm(deployment.runtimeRoot, { recursive: true });
  await mkdir(deployment.runtimeRoot);
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(crypto.randomUUID(), at(4), { state: 'verified' }),
  );
  await follow();
  expect((await readNodeReleases({}, root)).total).toBe(4);
});

test('the code of a refusal is said once, whether or not its message begins with it', async () => {
  const { root, deployment, follow } = await machine();
  const code = 'release-gate-unproven';
  const messages = [`${code}: absent: no gate ran`, 'absent: no gate ran', code];
  for (const [minute, message] of messages.entries())
    await appendObservationEvent(
      deployment.runtimeRoot,
      event(crypto.randomUUID(), at(minute + 1), {
        state: 'failed',
        operatorOutcome: { failure: { code, message } },
      }),
    );
  await follow();
  const { releases } = await readNodeReleases({}, root);
  expect(releases.map(({ reason }) => reason).sort()).toEqual([
    code,
    `${code}: absent: no gate ran`,
    `${code}: absent: no gate ran`,
  ]);
});

test('a handover is found by number, adds nothing the second time and never replaces what the machine recorded', async () => {
  const { root, deployment, follow } = await machine();
  const own = crypto.randomUUID();
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(own, at(1), {
      state: 'failed',
      operatorOutcome: { failure: { code: 'gate-failed', message: 'red' } },
    }),
  );
  await follow();
  const {
    node: _node,
    transferred: _transferred,
    ...record
  } = only(await readNodeRelease(own, root));
  expect(record.reason).toBe('gate-failed: red');
  const handed = (id: string, nodeId: string, more = {}): TransferredRelease => ({
    ...record,
    id,
    nodeId,
    startedAt: at(1, 1),
    ...more,
  });
  const [older, gone] = [crypto.randomUUID(), crypto.randomUUID()];
  const records = parseTransferredReleases(
    [
      handed(older, 'node-before'),
      handed(gone, 'node-gone'),
      handed(own, 'node-now', { reason: 'told otherwise' }),
    ]
      .map((line) => JSON.stringify(line))
      .join('\n'),
  );
  const place = { root, ownNames: ['node-now', 'node-before'] };
  const accept = (list: TransferredRelease[], dryRun = false) =>
    acceptTransferredReleases(
      { records: list, from: 'the old keeper', dryRun, now: new Date(at(0, 12)) },
      place,
    );
  expect(await accept(records, true)).toMatchObject({ added: 2, known: 1, dryRun: true });
  expect(await readNodeRelease(older, root)).toEqual([]);
  expect(await accept(records)).toMatchObject({ added: 2, updated: 0, known: 1 });
  expect(await accept(records)).toMatchObject({ added: 0, updated: 0, known: 3 });
  expect(await accept([handed(gone, 'node-gone', { tag: 'v1' })])).toMatchObject({
    updated: 1,
  });

  expect(only(await readNodeRelease(own, root))).toMatchObject({
    reason: 'gate-failed: red',
    transferred: null,
  });
  expect(only(await readNodeRelease(older, root))).toMatchObject({
    node: null,
    transferred: { from: 'the old keeper', at: at(0, 12) },
  });
  /* Another machine's release is asked for by its name and stays out of this one's list. */
  expect((await readNodeReleases({}, root)).total).toBe(2);
  expect((await readNodeReleases({ node: 'node-gone' }, root)).total).toBe(1);
  expect((await readNodeReleases({ allNodes: true }, root)).total).toBe(3);

  /* What the machine left unsaid is filled in once, and what it said stands. */
  const { cwd: _omittedCwd, ...legacyRecordWithoutCwd } = record;
  expect(
    parseTransferredReleases(
      JSON.stringify({ ...legacyRecordWithoutCwd, nodeId: 'node-legacy' }),
    )[0]?.cwd,
  ).toBeUndefined();
  const fuller = handed(own, 'node-now', {
    reason: 'told otherwise',
    version: '1.4.0',
    actor: { kind: 'human', name: 'Release Owner' },
    availability: { status: 'measured', interruptionMs: 12 },
    commitSubject: 'feat: one',
  });
  expect(await accept([fuller])).toMatchObject({ updated: 1 });
  expect(await accept([fuller])).toMatchObject({ updated: 0, known: 1 });
  expect(only(await readNodeRelease(own, root))).toMatchObject({
    reason: 'gate-failed: red',
    version: '1.4.0',
    actor: { kind: 'human', name: 'Release Owner' },
    availability: { status: 'measured', interruptionMs: 12 },
    commitSubject: 'feat: one',
    startedAt: at(1),
    transferred: null,
  });

  /* A handed-over release becomes the machine's own once its journal tells of it. */
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(older, at(5), { state: 'verified' }),
  );
  await follow();
  expect(only(await readNodeRelease(older, root))).toMatchObject({
    outcome: 'verified',
    reason: null,
    startedAt: at(1, 1),
    transferred: null,
  });

  expect(() => parseTransferredReleases('\n{"id":1}')).toThrow(
    'release-transfer-record-invalid: line 2: ',
  );
});

test('two readers of one journal take every record in once', async () => {
  const { root, deployment, follow } = await machine();
  const other = createReleaseHistoryFollower({
    root,
    deployments: () => Promise.resolve([deployment]),
  });
  await Promise.all([follow(), other.follow()]);
  for (let minute = 1; minute <= 3; minute += 1)
    await appendObservationEvent(
      deployment.runtimeRoot,
      event(crypto.randomUUID(), at(minute), { state: 'verified' }),
    );
  await follow();
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(crypto.randomUUID(), at(4), { state: 'verified' }),
  );
  /* It stands where it stood before the first three, and goes on from where the history is. */
  expect(await other.follow()).toBe(1);
  expect((await readNodeReleases({}, root)).total).toBe(4);
});

test('a removed deployment is read to its end, and a history that cannot be written is said once', async () => {
  const { root, deployment } = await machine();
  const id = crypto.randomUUID();
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(id, at(1), { state: 'verified' }),
  );
  await followDeploymentReleases(root, deployment);
  expect(only(await readNodeRelease(id, root)).outcome).toBe('verified');

  const said: string[] = [];
  const follow = followingAloud(
    { follow: () => Promise.reject(new Error('disk full')) },
    (line) => said.push(line),
  );
  await follow();
  await follow();
  expect(said).toEqual(['release-history-not-followed: disk full']);
});

test('GitHub publications surface verified repository and releaseUrl while deployments, failed runs and non-release URLs stay null', async () => {
  const { root, deployment, publications, follow } = await machine();
  const githubCoordId = crypto.randomUUID();
  const githubDeclaredId = crypto.randomUUID();
  const githubPassportId = crypto.randomUUID();
  const githubMismatchId = crypto.randomUUID();
  const githubFailedId = crypto.randomUUID();
  const npmWithoutEvidenceId = crypto.randomUUID();
  const deployedWithRepoId = crypto.randomUUID();

  const monitorCheckout = await tempRoot('monitor-checkout-');
  await writeFile(
    path.join(monitorCheckout, '.passport.json'),
    JSON.stringify({ identity: { repositoryId: 'example/monitor' } }),
  );
  const foreignCheckout = await tempRoot('foreign-checkout-');
  await writeFile(
    path.join(foreignCheckout, '.passport.json'),
    JSON.stringify({ identity: { repositoryId: 'example/unrelated' } }),
  );

  const githubReleaseTarget = {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'toolkit',
    registry: 'github-release',
    packageName: 'toolkit',
  } as const;
  const githubTarget = {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'monitor',
    registry: 'github',
    packageName: 'monitor',
  } as const;

  /* 1) Coordination-observed GitHub release: Actions URL during pending never leaks as releaseUrl; published URL extracts repository. */
  await appendObservationEvent(
    publications,
    event(
      githubCoordId,
      at(1),
      {
        state: 'running',
        stage: 'publish',
        version: '1.2.0',
        tag: 'v1.2.0',
        plannedStages: ['intent', 'ci', 'publish'],
        evidence: {
          ci: 'https://github.com/example/toolkit/actions/runs/100',
          release: 'https://github.com/example/toolkit/actions/runs/101',
          coordination: {
            registry: { state: 'pending', url: null },
          },
        },
      },
      { eventType: 'release.publication/v1', observation: githubReleaseTarget },
    ),
  );
  await follow();
  expect(only(await readNodeRelease(githubCoordId, root))).toMatchObject({
    repository: null,
    releaseUrl: null,
  });

  await appendObservationEvent(
    publications,
    event(
      githubCoordId,
      at(2),
      {
        state: 'verified',
        stage: 'publish',
        version: '1.2.0',
        tag: 'v1.2.0',
        plannedStages: ['intent', 'ci', 'publish'],
        evidence: {
          ci: 'https://github.com/example/toolkit/actions/runs/100',
          release: 'https://github.com/example/toolkit/releases/tag/v1.2.0',
          coordination: {
            registry: {
              state: 'published',
              url: 'https://github.com/example/toolkit/releases/tag/v1.2.0',
            },
          },
        },
      },
      { eventType: 'release.publication/v1', observation: githubReleaseTarget },
    ),
  );

  /* 2) Verified `github` publication with declared releaseContent.repositoryId + tag derives canonical GitHub Release URL once verified. */
  await appendObservationEvent(
    publications,
    event(
      githubDeclaredId,
      at(3),
      {
        state: 'running',
        stage: 'publish',
        version: '0.12.0',
        tag: 'v0.12.0',
        plannedStages: ['publish'],
        releaseContent: {
          status: 'declared',
          repositoryId: 'example/monitor',
          units: [{ unit: { id: 'monitor' }, version: '0.12.0' }],
        },
        evidence: { ci: null, release: null },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );
  await follow();
  expect(only(await readNodeRelease(githubDeclaredId, root))).toMatchObject({
    repository: 'example/monitor',
    releaseUrl: null,
  });
  await appendObservationEvent(
    publications,
    event(
      githubDeclaredId,
      at(4),
      {
        state: 'verified',
        stage: 'publish',
        version: '0.12.0',
        tag: 'v0.12.0',
        plannedStages: ['publish'],
        evidence: { ci: null, release: null },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );

  /* 3) Verified `github` publication with matching cwd/.passport.json resolves repository + releaseUrl; mismatched passport stays null. */
  await appendObservationEvent(
    publications,
    event(
      githubPassportId,
      at(5),
      {
        state: 'verified',
        stage: 'publish',
        version: '0.12.1',
        tag: 'v0.12.1',
        plannedStages: ['publish'],
        cwd: monitorCheckout,
        evidence: { ci: null, release: null },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );
  await appendObservationEvent(
    publications,
    event(
      githubMismatchId,
      at(6),
      {
        state: 'verified',
        stage: 'publish',
        version: '0.12.2',
        tag: 'v0.12.2',
        plannedStages: ['publish'],
        cwd: foreignCheckout,
        evidence: {
          ci: null,
          release: 'http://github.com/example/monitor/releases/tag/v0.12.2',
        },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );

  /* 4) Negative controls: failed GitHub run, npm-only run without release evidence, and deployment with repo + tag keep releaseUrl null. */
  await appendObservationEvent(
    publications,
    event(
      githubFailedId,
      at(7),
      {
        state: 'failed',
        stage: 'publish',
        version: '0.12.3',
        tag: 'v0.12.3',
        detail: 'upload failed',
        plannedStages: ['publish'],
        releaseContent: {
          status: 'declared',
          repositoryId: 'example/monitor',
          units: [{ unit: { id: 'monitor' }, version: '0.12.3' }],
        },
        evidence: {
          ci: null,
          release: [
            'https://',
            'user',
            ':',
            'pass',
            '@github.com/example/monitor/releases/tag/v0.12.3',
          ].join(''),
        },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );
  await appendObservationEvent(
    publications,
    event(
      npmWithoutEvidenceId,
      at(8),
      {
        state: 'verified',
        stage: 'npm',
        version: '2.0.0',
        tag: 'v2.0.0',
        plannedStages: ['npm'],
        releaseContent: {
          status: 'declared',
          repositoryId: 'example/kit',
          units: [{ unit: { id: 'kit' }, version: '2.0.0' }],
        },
        evidence: { ci: null, release: null },
      },
      { eventType: 'release.publication/v1', observation: PACKAGE },
    ),
  );
  await appendObservationEvent(
    deployment.runtimeRoot,
    event(deployedWithRepoId, at(9), {
      state: 'verified',
      version: '1.5.0',
      tag: 'v1.5.0',
      releaseContent: {
        status: 'declared',
        repositoryId: 'example/shop',
        units: [{ unit: { id: 'web' }, version: '1.5.0' }],
      },
    }),
  );

  await follow();

  const summaries = new Map(
    (await readNodeReleases({}, root)).releases.map((entry) => [entry.id, entry]),
  );
  expect(summaries.get(githubCoordId)).toMatchObject({
    repository: 'example/toolkit',
    releaseUrl: 'https://github.com/example/toolkit/releases/tag/v1.2.0',
  });
  expect(summaries.get(githubDeclaredId)).toMatchObject({
    repository: 'example/monitor',
    releaseUrl: 'https://github.com/example/monitor/releases/tag/v0.12.0',
  });
  expect(summaries.get(githubPassportId)).toMatchObject({
    repository: 'example/monitor',
    releaseUrl: 'https://github.com/example/monitor/releases/tag/v0.12.1',
  });
  expect(summaries.get(githubMismatchId)).toMatchObject({
    repository: null,
    releaseUrl: null,
  });
  expect(summaries.get(githubFailedId)).toMatchObject({
    repository: 'example/monitor',
    releaseUrl: null,
  });
  expect(summaries.get(npmWithoutEvidenceId)).toMatchObject({
    repository: 'example/kit',
    releaseUrl: null,
  });
  expect(summaries.get(deployedWithRepoId)).toMatchObject({
    kind: 'deployment',
    repository: 'example/shop',
    releaseUrl: null,
  });
});

test('upgrading a format-2 history replays existing journals to backfill repository and releaseUrl without losing state', async () => {
  const { root, publications, deployment, follow } = await machine();
  const id = crypto.randomUUID();
  const githubTarget = {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'monitor',
    registry: 'github',
    packageName: 'monitor',
  } as const;
  await appendObservationEvent(
    publications,
    event(
      id,
      at(1),
      {
        state: 'running',
        stage: 'build',
        version: '0.12.0',
        tag: 'v0.12.0',
        plannedStages: ['build', 'publish'],
        releaseContent: {
          status: 'declared',
          repositoryId: 'example/monitor',
          units: [{ unit: { id: 'monitor' }, version: '0.12.0' }],
        },
        evidence: { ci: null, release: null },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );
  await appendObservationEvent(
    publications,
    event(
      id,
      at(2),
      {
        state: 'verified',
        stage: 'publish',
        version: '0.12.0',
        tag: 'v0.12.0',
        plannedStages: ['build', 'publish'],
        evidence: {
          ci: null,
          release: 'https://github.com/example/monitor/releases/tag/v0.12.0',
        },
      },
      { eventType: 'release.publication/v1', observation: githubTarget },
    ),
  );
  await follow();

  /* Simulate a pre-v3 SQLite row written before repository/releaseUrl existed. */
  const db = new Database(path.join(root, 'releases.sqlite'));
  try {
    const row = z
      .object({ release: z.string() })
      .parse(db.query('SELECT release FROM releases WHERE id = ?').get(id));
    const legacy = z.record(z.string(), z.unknown()).parse(JSON.parse(row.release));
    delete legacy.repository;
    delete legacy.releaseUrl;
    db.query('UPDATE releases SET release = ? WHERE id = ?').run(
      JSON.stringify(legacy),
      id,
    );
    db.run('PRAGMA user_version = 2');
  } finally {
    db.close();
  }
  expect(only(await readNodeRelease(id, root)).releaseUrl).toBeUndefined();

  /* A fresh follower opens the format-2 store, upgrades to format 3, and replays the journal. */
  const upgraded = createReleaseHistoryFollower({
    root,
    publicationRoot: publications,
    deployments: () => Promise.resolve([deployment]),
    now: () => new Date(at(0, 12)),
  });
  expect(await upgraded.follow()).toBe(2);
  const page = await readNodeReleases({ kind: 'publication' }, root);
  expect(page.completeSince).toBe(at(0, 11));
  expect(page.releases[0]).toMatchObject({
    id,
    outcome: 'verified',
    repository: 'example/monitor',
    releaseUrl: 'https://github.com/example/monitor/releases/tag/v0.12.0',
  });
});
