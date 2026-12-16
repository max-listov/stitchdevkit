import { expect, test } from 'bun:test';
import path from 'node:path';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { renderAppsSnapshot } from '../src/apps/presenters.ts';
import {
  HostAppRowSchema,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import {
  HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE,
  HostAppsSnapshotV2Schema,
} from '../src/host-apps/snapshot-v2.ts';
import type { HostAppsSnapshotResponse } from '../src/node/resident/node-read-contract.ts';
import type { ResidentNodeReadRequest } from '../src/node/resident/node-read-request.ts';
import {
  refusesHostAppsSnapshotField,
  requestHostAppsSnapshot,
} from '../src/node/resident/node-read-snapshot-encoding.ts';
import {
  liftHostAppsSnapshotResponse,
  snapshotResponseForReader,
} from '../src/node/resident/node-read-snapshot-version.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';

/*
 * `host-apps-snapshot/v3` adds a row's next restart delay and the `crash-looping` state. Readers
 * before 0.310.0 parse `v2` strictly, so a field or a state they do not know fails their whole
 * read; for one release a node answers them `v2`, and a reader of 0.310.0 reads such a node's `v2`
 * as `v3`.
 */

function crashLoopingRow() {
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'production',
      targetId: 'api',
    },
    selector: 'fixture/primary/production/api',
    alias: 'api',
    process: 'api',
    state: 'crash-looping',
    incident: 'exit-code/restarting',
    releaseSha: 'a'.repeat(40),
    unit: 'fixture-api.service',
    pid: null,
    uptimeMs: null,
    restarts: 4,
    nextRestartDelayMs: 60_000,
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  });
}

function snapshot(): HostAppsSnapshot {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v3',
    catalogRevision: 1,
    revisionSha256: 'b'.repeat(64),
    capturedAt: '2026-12-08T10:00:00.000Z',
    outcome: 'ok',
    rows: [crashLoopingRow()],
    errors: [],
  });
}

const requestId = crypto.randomUUID();

function response(): HostAppsSnapshotResponse {
  return {
    schema: 'resident-node-read-response/v1',
    requestId,
    status: 'ok',
    operation: 'host-apps-snapshot',
    result: snapshot(),
  };
}

test('a reader before v3 cannot read a v3 row, and is answered one it can', () => {
  /* The strict v2 schema is what those readers run: it refuses the new field and the new state. */
  expect(
    HostAppsSnapshotV2Schema.safeParse({ ...snapshot(), schema: 'host-apps-snapshot/v2' })
      .success,
  ).toBe(false);

  const answered = snapshotResponseForReader(response(), {});
  const v2 = HostAppsSnapshotV2Schema.parse(answered.result);
  expect(v2.schema).toBe('host-apps-snapshot/v2');
  expect(v2.rows[0]?.state).toBe('failed');
  expect(v2.rows[0]).not.toHaveProperty('nextRestartDelayMs');

  const declared = snapshotResponseForReader(response(), {
    snapshotSchema: 'host-apps-snapshot/v3',
  });
  expect(HostAppsSnapshotSchema.parse(declared.result).rows[0]).toMatchObject({
    state: 'crash-looping',
    nextRestartDelayMs: 60_000,
  });
});

test('a conditional answer carries its snapshot in the version the reader reads', () => {
  const full: HostAppsSnapshotResponse = {
    ...response(),
    result: {
      schema: 'host-apps-conditional-read/v1',
      status: 'full',
      revision: 'c'.repeat(64),
      observedAt: '2026-12-08T10:00:00.000Z',
      snapshot: snapshot(),
    },
  };
  const answered = snapshotResponseForReader(full, {}).result;
  if (!('snapshot' in answered) || answered.snapshot === undefined)
    throw new Error('the full answer lost its snapshot');
  expect(answered.snapshot.schema).toBe('host-apps-snapshot/v2');
});

test('a v2 answer of an older node is read as v3, which knows no delay and no crash loop there', () => {
  const older = snapshotResponseForReader(response(), {});
  expect(liftHostAppsSnapshotResponse(older)).toMatchObject({
    result: {
      schema: 'host-apps-snapshot/v3',
      rows: [{ state: 'failed', nextRestartDelayMs: null }],
    },
  });
  /* A v3 answer is not touched. */
  const current = response();
  expect(liftHostAppsSnapshotResponse(current)).toBe(current);
});

test('a reader asks for v3 first and for less from a node that refuses the field', async () => {
  const request: ResidentNodeReadRequest = {
    schema: 'resident-node-read-request/v1',
    requestId,
    operation: 'host-apps-snapshot',
  };
  const refusal = {
    schema: 'resident-node-read-response/v1',
    requestId,
    status: 'refused',
    reason: 'invalid-request',
  };
  for (const [knows, asked] of [
    [['snapshotSchema', 'acceptGzip'], 1],
    [['acceptGzip'], 2],
    [[], 3],
  ] satisfies [string[], number][]) {
    const sent: ResidentNodeReadRequest[] = [];
    const answer = await requestHostAppsSnapshot(
      request,
      async (attempt) => {
        sent.push(attempt);
        const unknown = Object.keys(attempt).filter(
          (field) => !['schema', 'requestId', 'operation', ...knows].includes(field),
        );
        return unknown.length > 0 ? refusal : response();
      },
      refusesHostAppsSnapshotField,
    );
    expect(sent).toHaveLength(asked);
    expect(sent[0]).toMatchObject({
      snapshotSchema: 'host-apps-snapshot/v3',
      acceptGzip: true,
    });
    expect(answer).toEqual(response());
  }
});

test('a crash-looping row is not healthy in the apps listing or the doctor', async () => {
  expect(renderAppsSnapshot(snapshot())).toContain('crash-looping');
  /* The node around the doctor is quiet, so only the rows decide; the same rows running are ok. */
  const doctorOf = (rows: HostAppsSnapshot['rows']) =>
    hostAppsDoctor(
      {
        snapshot: async () => ({ ...snapshot(), rows }),
        eventEvidence: async () => ({ status: 'ok', events: [] }),
        pendingRestartIntents: async () => [],
        releasesOfAnotherIdentity: async () => [],
      },
      {
        gitVersion: async () => 'git version 2.43.0',
        measureOutsideQueue: async () => [],
        inspectTrafficSwitch: undeclaredTrafficSwitch,
        inspectNodeRuntimes: emptyNodeRuntimes,
        readMemoryPauses: async () => ({
          status: 'unmanaged',
          observedAt: '2026-12-08T10:00:00.000Z',
        }),
      },
    );
  expect((await doctorOf([crashLoopingRow()])).status).toBe('degraded');
  expect((await doctorOf([{ ...crashLoopingRow(), state: 'running' }])).status).toBe(
    'ok',
  );
});

test('the v2 window closes on the date the operator documentation gives', async () => {
  expect(HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const documentation = await Bun.file(
    path.join(import.meta.dir, '../../../../docs/architecture/host-apps-operator.md'),
  ).text();
  expect(documentation.replace(/\s+/g, ' ')).toContain(
    `closes in the first release after ${HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE} (\`HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE\``,
  );
});
