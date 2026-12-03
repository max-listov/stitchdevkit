import { afterEach, describe, expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { EpochOpenRequest } from '../src/epochs/baseline-contract.ts';
import { activeBaselineFile, readActiveBaseline } from '../src/epochs/baseline-store.ts';
import type { NodeEpochRequest } from '../src/epochs/node-contract.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';
import { createEpochHost, type EpochHost, identity } from './epochs-host-fixture.ts';
import {
  callNodeEpoch,
  stagedNodeEnvironment,
  unprivilegedUid,
} from './epochs-node-fixture.ts';

let fixture: EpochHost | null = null;
afterEach(() => {
  fixture = null;
});

async function node(): Promise<EpochHost> {
  fixture = await createEpochHost();
  return fixture;
}

const OPEN: Omit<EpochOpenRequest, 'subject'> = {
  epochId: 'production/2026-10-05',
  releaseSha: 'c'.repeat(40),
  auditNotBefore: '2026-10-07T00:00:00.000Z',
  cadence: 'P5D',
  scope: 'project-logs',
};

function openRequest(overrides: Partial<typeof OPEN> = {}): NodeEpochRequest {
  return { op: 'baseline-write', request: { ...OPEN, ...overrides, subject: identity } };
}

describe('node-epoch refuses anyone but root', () => {
  test('a non-root caller gets a typed refusal and changes nothing; root, asked the same, writes', async () => {
    const f = await node();
    const refused = await callNodeEpoch(
      stagedNodeEnvironment(f, { uid: unprivilegedUid }),
      openRequest(),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.response).toMatchObject({
      schema: 'node-epoch-refusal/v1',
      code: 'epoch-requires-root',
    });
    expect(await Bun.file(activeBaselineFile(f.runtimeRoot)).exists()).toBeFalse();

    const written = await callNodeEpoch(stagedNodeEnvironment(f), openRequest());
    expect(written.exitCode).toBe(0);
    expect(written.response.schema).toBe('node-epoch-baseline-write/v1');
    expect(await Bun.file(activeBaselineFile(f.runtimeRoot)).exists()).toBeTrue();
  });

  test('every operation is refused, not only the writers', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f, { uid: unprivilegedUid });
    const requests: NodeEpochRequest[] = [
      { op: 'subject', identity },
      { op: 'baseline-read', identity },
      { op: 'reset-preview', identity, extras: [] },
    ];
    for (const request of requests) {
      const { response } = await callNodeEpoch(environment, request);
      expect(response).toMatchObject({ code: 'epoch-requires-root' });
    }
  });
});

describe('subject and baseline', () => {
  test('the subject names the serving release and the node clock', async () => {
    const f = await node();
    const { response } = await callNodeEpoch(stagedNodeEnvironment(f), {
      op: 'subject',
      identity,
    });
    expect(response).toMatchObject({
      schema: 'node-epoch-subject/v1',
      releaseSha: f.subject.releaseSha,
      activatedAt: f.subject.activatedAt,
    });
  });

  test('the host stamps startedAt to the second; the same open again is unchanged, another field is a conflict', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f, {
      now: () => new Date('2026-10-05T04:28:36.789Z'),
    });
    const first = await callNodeEpoch(environment, openRequest());
    expect(first.response).toMatchObject({
      open: { outcome: 'opened', baseline: { startedAt: '2026-10-05T04:28:36.000Z' } },
    });
    const again = await callNodeEpoch(environment, openRequest());
    expect(again.response).toMatchObject({ open: { outcome: 'unchanged' } });
    const conflict = await callNodeEpoch(environment, openRequest({ cadence: 'P7D' }));
    expect(conflict.exitCode).toBe(1);
    expect(conflict.response).toMatchObject({ code: 'epoch-baseline-conflict' });
    expect(conflict.response).toMatchObject({
      detail: expect.not.stringContaining('epoch-baseline-conflict'),
    });
    const read = await callNodeEpoch(environment, { op: 'baseline-read', identity });
    expect(read.response).toMatchObject({ baseline: { cadence: 'P5D' } });
    expect(
      JSON.parse(await readFile(activeBaselineFile(f.runtimeRoot), 'utf8')),
    ).toMatchObject({
      cadence: 'P5D',
    });
  });

  test('a window without a baseline is refused as not open, not answered with zeros', async () => {
    const f = await node();
    const { response } = await callNodeEpoch(stagedNodeEnvironment(f), {
      op: 'window',
      identity,
      extras: f.extraLogs,
      from: '2026-10-01T00:00:00.000Z',
    });
    expect(response).toMatchObject({ code: 'epoch-not-open' });
  });
});

describe('window', () => {
  test('reads the project logs as named sources and says what it could not list', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f);
    await callNodeEpoch(environment, openRequest());
    const { response } = await callNodeEpoch(environment, {
      op: 'window',
      identity,
      extras: f.extraLogs,
      from: '2026-10-01T00:00:00.000Z',
    });
    if (response.schema !== 'node-epoch-window/v1') throw new Error(response.schema);
    const ids = response.window.sources.map((source) => source.id);
    expect(ids).toContain('sample-api');
    expect(ids).toContain('web-access');
    expect(ids).toContain('web:access');
    /* No release journal on the staged node: the window says so instead of listing no releases. */
    expect(response.runs).toMatchObject({ status: 'ok', gap: true });
    expect(response.resources.rows.map((row) => row.processName)).toEqual(['sample-api']);
    expect(response.window.windowFrom).toBe(response.baseline.startedAt);
  });

  test('refuses with epoch-baseline-conflict when the active baseline rotates during window scan', async () => {
    const f = await node();
    const baseEnvironment = stagedNodeEnvironment(f, {
      now: () => new Date('2026-10-05T04:28:36Z'),
    });
    await callNodeEpoch(baseEnvironment, openRequest());
    let rotated = false;
    const racingEnvironment = {
      ...baseEnvironment,
      readRuns: async (input: Parameters<typeof baseEnvironment.readRuns>[0]) => {
        if (!rotated) {
          rotated = true;
          await callNodeEpoch(
            stagedNodeEnvironment(f, { now: () => new Date('2026-10-06T00:00:00Z') }),
            openRequest({ epochId: 'production/2026-10-06' }),
          );
        }
        return baseEnvironment.readRuns(input);
      },
    };
    const refused = await callNodeEpoch(racingEnvironment, {
      op: 'window',
      identity,
      extras: f.extraLogs,
      from: '2026-10-01T00:00:00.000Z',
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.response).toMatchObject({
      schema: 'node-epoch-refusal/v1',
      code: 'epoch-baseline-conflict',
    });
    if (refused.response.schema !== 'node-epoch-refusal/v1')
      throw new Error(refused.response.schema);
    expect(refused.response.detail).toContain('production/2026-10-05');
    expect(refused.response.detail).toContain('production/2026-10-06');
    expect(refused.response.detail).not.toContain('epoch-baseline-conflict');
  });

  test('refuses with epoch-baseline-conflict when the active baseline disappears during window scan', async () => {
    const f = await node();
    const baseEnvironment = stagedNodeEnvironment(f);
    await callNodeEpoch(baseEnvironment, openRequest());
    const racingEnvironment = {
      ...baseEnvironment,
      readRuns: async (input: Parameters<typeof baseEnvironment.readRuns>[0]) => {
        await rm(activeBaselineFile(f.runtimeRoot), { force: true });
        return baseEnvironment.readRuns(input);
      },
    };
    const refused = await callNodeEpoch(racingEnvironment, {
      op: 'window',
      identity,
      extras: f.extraLogs,
      from: '2026-10-01T00:00:00.000Z',
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.response).toMatchObject({
      schema: 'node-epoch-refusal/v1',
      code: 'epoch-baseline-conflict',
    });
  });

  test('refuses baseline-read and window with epoch-baseline-identity-mismatch for foreign placement fields', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f);
    await callNodeEpoch(environment, openRequest());
    const file = activeBaselineFile(f.runtimeRoot);
    const original = await readActiveBaseline(f.runtimeRoot);
    if (!original) throw new Error('expected staged baseline');
    const cases: readonly { label: string; foreign: ReleaseObservationIdentity }[] = [
      {
        label: 'deploymentId',
        foreign: { ...identity, deploymentId: 'other-placement' },
      },
      { label: 'projectId', foreign: { ...identity, projectId: 'other-app' } },
      { label: 'environment', foreign: { ...identity, environment: 'staging' } },
    ];
    const requests: NodeEpochRequest[] = [
      { op: 'baseline-read', identity },
      {
        op: 'window',
        identity,
        extras: f.extraLogs,
        from: '2026-10-01T00:00:00.000Z',
      },
    ];
    for (const { foreign } of cases) {
      await writeFile(file, `${JSON.stringify({ ...original, subject: foreign })}\n`);
      const expected = `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
      const found = `${foreign.projectId}/${foreign.deploymentId}/${foreign.environment}`;
      for (const request of requests) {
        const refused = await callNodeEpoch(environment, request);
        expect(refused.exitCode).toBe(1);
        expect(refused.response).toMatchObject({
          schema: 'node-epoch-refusal/v1',
          code: 'epoch-baseline-identity-mismatch',
        });
        if (refused.response.schema !== 'node-epoch-refusal/v1')
          throw new Error(refused.response.schema);
        expect(refused.response.detail).toContain(found);
        expect(refused.response.detail).toContain(expected);
        expect(refused.response.detail).not.toContain('epoch-baseline-identity-mismatch');
      }
    }
    /* Positive control: restoring the matching placement identity allows both reads again. */
    await writeFile(file, `${JSON.stringify(original)}\n`);
    const readOk = await callNodeEpoch(environment, { op: 'baseline-read', identity });
    expect(readOk.exitCode).toBe(0);
    expect(readOk.response.schema).toBe('node-epoch-baseline/v1');
    const windowOk = await callNodeEpoch(environment, {
      op: 'window',
      identity,
      extras: f.extraLogs,
      from: '2026-10-01T00:00:00.000Z',
    });
    expect(windowOk.exitCode).toBe(0);
    expect(windowOk.response.schema).toBe('node-epoch-window/v1');
  });

  test('refuses with epoch-baseline-identity-mismatch when baseline placement identity swaps during window scan', async () => {
    const f = await node();
    const baseEnvironment = stagedNodeEnvironment(f, {
      now: () => new Date('2026-10-05T04:28:36Z'),
    });
    await callNodeEpoch(baseEnvironment, openRequest());
    const file = activeBaselineFile(f.runtimeRoot);
    const original = await readActiveBaseline(f.runtimeRoot);
    if (!original) throw new Error('expected staged baseline');
    const swappedSubject: ReleaseObservationIdentity = {
      ...identity,
      deploymentId: 'other-placement',
    };
    const racingEnvironment = {
      ...baseEnvironment,
      readRuns: async (input: Parameters<typeof baseEnvironment.readRuns>[0]) => {
        await writeFile(
          file,
          `${JSON.stringify({ ...original, subject: swappedSubject })}\n`,
        );
        return baseEnvironment.readRuns(input);
      },
    };
    const refused = await callNodeEpoch(racingEnvironment, {
      op: 'window',
      identity,
      extras: f.extraLogs,
      from: '2026-10-01T00:00:00.000Z',
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.response).toMatchObject({
      schema: 'node-epoch-refusal/v1',
      code: 'epoch-baseline-identity-mismatch',
    });
    if (refused.response.schema !== 'node-epoch-refusal/v1')
      throw new Error(refused.response.schema);
    expect(refused.response.detail).toContain('sample-app/other-placement/production');
    expect(refused.response.detail).toContain('sample-app/primary/production');
    expect(refused.response.detail).not.toContain('epoch-baseline-identity-mismatch');
  });
});

describe('reset over the command', () => {
  test('a digest that is not the previewed list refuses and leaves every file; the previewed digest empties them', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f);
    const previewed = await callNodeEpoch(environment, {
      op: 'reset-preview',
      identity,
      extras: f.extraLogs,
    });
    if (previewed.response.schema !== 'node-epoch-reset-preview/v1')
      throw new Error(previewed.response.schema);
    const { digest } = previewed.response.preview;

    const wrong = await callNodeEpoch(environment, {
      op: 'reset-execute',
      identity,
      extras: f.extraLogs,
      digest: 'f'.repeat(64),
    });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.response).toMatchObject({ code: 'epoch-reset-inventory-drift' });
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('out line\n');

    const done = await callNodeEpoch(environment, {
      op: 'reset-execute',
      identity,
      extras: f.extraLogs,
      digest,
    });
    expect(done.response).toMatchObject({ outcome: { status: 'complete' } });
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('');
  });
});

const SWITCHED = 'd'.repeat(40);

describe('a new open is bound to the release the node serves now', () => {
  test('a release switched after the subject was read refuses the open and keeps the active baseline', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f);
    const earlier = await callNodeEpoch(
      environment,
      openRequest({ epochId: 'production/2026-10-04' }),
    );
    expect(earlier.exitCode).toBe(0);
    f.subject.releaseSha = SWITCHED;
    const refused = await callNodeEpoch(environment, openRequest());
    expect(refused.exitCode).toBe(1);
    expect(refused.response).toMatchObject({
      schema: 'node-epoch-refusal/v1',
      code: 'epoch-serving-release-changed',
    });
    expect(refused.stdout).toContain(OPEN.releaseSha);
    expect(refused.stdout).toContain(SWITCHED);
    expect(await readActiveBaseline(f.runtimeRoot)).toMatchObject({
      epochId: 'production/2026-10-04',
    });
  });

  test('with no baseline at all the refused open writes none', async () => {
    const f = await node();
    f.subject.releaseSha = SWITCHED;
    const refused = await callNodeEpoch(stagedNodeEnvironment(f), openRequest());
    expect(refused.response).toMatchObject({ code: 'epoch-serving-release-changed' });
    expect(await Bun.file(activeBaselineFile(f.runtimeRoot)).exists()).toBeFalse();
  });

  test('control: the same open at the release that is serving is written', async () => {
    const f = await node();
    const written = await callNodeEpoch(stagedNodeEnvironment(f), openRequest());
    expect(written.response).toMatchObject({ open: { outcome: 'opened' } });
  });

  test('an adoption states its own start and keeps its historical release', async () => {
    const f = await node();
    f.subject.releaseSha = SWITCHED;
    const adopted = await callNodeEpoch(stagedNodeEnvironment(f), {
      op: 'baseline-write',
      request: {
        ...OPEN,
        subject: identity,
        startedAt: '2026-10-01T00:00:00.000Z',
      },
    });
    expect(adopted.exitCode).toBe(0);
    expect(adopted.response).toMatchObject({
      open: { outcome: 'opened', baseline: { releaseSha: OPEN.releaseSha } },
    });
  });

  test('repeating the open of the active epoch is unchanged even after the release moved on', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f);
    await callNodeEpoch(environment, openRequest());
    f.subject.releaseSha = SWITCHED;
    const again = await callNodeEpoch(environment, openRequest());
    expect(again.exitCode).toBe(0);
    expect(again.response).toMatchObject({ open: { outcome: 'unchanged' } });
  });

  test('a held deploy lock refuses a new open and writes nothing', async () => {
    const f = await node();
    const environment = stagedNodeEnvironment(f);
    const refused = await withKernelFileLock(
      path.join(f.runtimeRoot, '.deploy.lock'),
      () => callNodeEpoch(environment, openRequest()),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.response).toMatchObject({ code: 'epoch-open-deploy-lock-held' });
    expect(await Bun.file(activeBaselineFile(f.runtimeRoot)).exists()).toBeFalse();
  });
});
