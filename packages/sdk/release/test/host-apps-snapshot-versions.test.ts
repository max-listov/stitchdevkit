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
  HostAppsSnapshotV3Schema,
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
 * `host-apps-snapshot/v4` adds required `management` (`release` | `declared` | `ad-hoc`) to every
 * row so process origin is independent of `identity.environment`. Readers on `v3` and `v2` parse
 * strictly, so a node projects `v3`/`v2` on demand and lifts older answers back to `v4`.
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
    management: 'release',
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
    schema: 'host-apps-snapshot/v4',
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

test('readers on v2 and v3 cannot read raw v4 rows, and are answered projections they parse', () => {
  /* Strict v2 and v3 schemas refuse unknown fields added in later versions. */
  expect(
    HostAppsSnapshotV2Schema.safeParse({ ...snapshot(), schema: 'host-apps-snapshot/v2' })
      .success,
  ).toBe(false);
  expect(
    HostAppsSnapshotV3Schema.safeParse({ ...snapshot(), schema: 'host-apps-snapshot/v3' })
      .success,
  ).toBe(false);

  const answeredV2 = snapshotResponseForReader(response(), {});
  const v2 = HostAppsSnapshotV2Schema.parse(answeredV2.result);
  expect(v2.schema).toBe('host-apps-snapshot/v2');
  expect(v2.rows[0]?.state).toBe('failed');
  expect(v2.rows[0]).not.toHaveProperty('nextRestartDelayMs');
  expect(v2.rows[0]).not.toHaveProperty('management');

  const answeredV3 = snapshotResponseForReader(response(), {
    snapshotSchema: 'host-apps-snapshot/v3',
  });
  const v3 = HostAppsSnapshotV3Schema.parse(answeredV3.result);
  expect(v3.schema).toBe('host-apps-snapshot/v3');
  expect(v3.rows[0]?.state).toBe('crash-looping');
  expect(v3.rows[0]?.nextRestartDelayMs).toBe(60_000);
  expect(v3.rows[0]).not.toHaveProperty('management');

  const declaredV4 = snapshotResponseForReader(response(), {
    snapshotSchema: 'host-apps-snapshot/v4',
  });
  expect(HostAppsSnapshotSchema.parse(declaredV4.result).rows[0]).toMatchObject({
    management: 'release',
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
  const answeredV2 = snapshotResponseForReader(full, {}).result;
  if (!('snapshot' in answeredV2) || answeredV2.snapshot === undefined)
    throw new Error('the full answer lost its snapshot');
  expect(answeredV2.snapshot.schema).toBe('host-apps-snapshot/v2');

  const answeredV3 = snapshotResponseForReader(full, {
    snapshotSchema: 'host-apps-snapshot/v3',
  }).result;
  if (!('snapshot' in answeredV3) || answeredV3.snapshot === undefined)
    throw new Error('the full answer lost its v3 snapshot');
  expect(answeredV3.snapshot.schema).toBe('host-apps-snapshot/v3');
});

test('v2 and v3 answers of older nodes lift to v4 with inferred management', () => {
  const olderV2 = snapshotResponseForReader(response(), {});
  expect(liftHostAppsSnapshotResponse(olderV2)).toMatchObject({
    result: {
      schema: 'host-apps-snapshot/v4',
      rows: [{ management: 'release', state: 'failed', nextRestartDelayMs: null }],
    },
  });
  const olderV3 = snapshotResponseForReader(response(), {
    snapshotSchema: 'host-apps-snapshot/v3',
  });
  expect(liftHostAppsSnapshotResponse(olderV3)).toMatchObject({
    result: {
      schema: 'host-apps-snapshot/v4',
      rows: [
        { management: 'release', state: 'crash-looping', nextRestartDelayMs: 60_000 },
      ],
    },
  });
  /* A v4 answer is not touched. */
  const current = response();
  expect(liftHostAppsSnapshotResponse(current)).toBe(current);
});

test('a reader asks for v4 first, then v3, then compressed v2, then legacy', async () => {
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
  for (const [mode, asked] of [
    ['v4', 1],
    ['v3', 2],
    ['gzip-only', 3],
    ['legacy', 4],
  ] satisfies [string, number][]) {
    const sent: ResidentNodeReadRequest[] = [];
    const answer = await requestHostAppsSnapshot(
      request,
      async (attempt) => {
        sent.push(attempt);
        if (attempt.operation !== 'host-apps-snapshot') return response();
        if (mode === 'v4') return response();
        if (mode === 'v3') {
          return attempt.snapshotSchema === 'host-apps-snapshot/v4'
            ? refusal
            : response();
        }
        if (mode === 'gzip-only') {
          return attempt.snapshotSchema !== undefined ? refusal : response();
        }
        return attempt.acceptGzip !== undefined || attempt.snapshotSchema !== undefined
          ? refusal
          : response();
      },
      refusesHostAppsSnapshotField,
    );
    expect(sent).toHaveLength(asked);
    expect(sent[0]).toMatchObject({
      snapshotSchema: 'host-apps-snapshot/v4',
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
        resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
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
