import { expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  HostAppRowSchema,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import {
  withDevStandErrors,
  withDevStandRows,
} from '../src/host-apps/dev-stand-overlay.ts';

/*
 * A dev stand overlay validates only the rows and errors it adds to a snapshot its operator has
 * validated already. What it adds still meets the row contract: a field the overlay leaves out is
 * given its default, and a row or an error the contract refuses is refused.
 */

function rowInput(name: string): z.input<typeof HostAppRowSchema> {
  return {
    identity: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'development',
      targetId: name,
    },
    management: 'declared',
    selector: `fixture/primary/development/${name}`,
    alias: name,
    process: name,
    state: 'running',
    incident: null,
    releaseSha: 'a'.repeat(40),
    unit: `fixture-${name}-dev.service`,
    pid: 41,
    uptimeMs: 1_000,
    restarts: 0,
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  };
}

function base(): HostAppsSnapshot {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    catalogRevision: 1,
    revisionSha256: 'b'.repeat(64),
    capturedAt: '2026-12-18T20:00:00.000Z',
    outcome: 'ok',
    rows: [HostAppRowSchema.parse(rowInput('web'))],
    errors: [],
  });
}

test('an overlay row is given the defaults it leaves out and merged by selector', () => {
  const merged = withDevStandRows(base(), [rowInput('api')], []);
  expect(merged.outcome).toBe('ok');
  expect(merged.rows.map((row) => row.selector)).toEqual([
    'fixture/primary/development/api',
    'fixture/primary/development/web',
  ]);
  expect(merged.rows[0]?.cpuPercent).toBeNull();
  expect(HostAppsSnapshotSchema.parse(merged)).toEqual(merged);
});

test('an overlay row or error the contract refuses is refused', () => {
  // What arrives from a damaged overlay is untyped data; JSON is how it reaches the overlay here.
  const sleeping = JSON.parse(JSON.stringify({ ...rowInput('api'), state: 'sleeping' }));
  expect(() => withDevStandRows(base(), [sleeping], [])).toThrow();
  const guessed = JSON.parse(
    JSON.stringify({ deployment: 'dev-stands-units', outcome: 'guessed' }),
  );
  expect(() => withDevStandErrors(base(), [guessed])).toThrow();
  expect(() => withDevStandRows(base(), [], [guessed])).toThrow();
});

test('an overlay error degrades the snapshot', () => {
  const degraded = withDevStandErrors(base(), [
    { deployment: 'dev-stands-units', outcome: 'observation-failed' },
  ]);
  expect(degraded.outcome).toBe('degraded');
  expect(degraded.errors).toEqual([
    { deployment: 'dev-stands-units', outcome: 'observation-failed' },
  ]);
  expect(withDevStandRows(base(), [], degraded.errors).outcome).toBe('degraded');
});
