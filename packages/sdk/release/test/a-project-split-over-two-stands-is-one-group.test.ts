import { expect, test } from 'bun:test';
import { buildVisibleAppsItems } from '../src/apps/console-tree.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../src/host-apps/dev-stand-discovery.ts';

function standRow(stand: string, role: string, releaseSha = DEV_STAND_ZERO_RELEASE_SHA) {
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: 'voice',
      deploymentId: stand,
      environment: 'development',
      targetId: role,
    },
    management: releaseSha === DEV_STAND_ZERO_RELEASE_SHA ? 'declared' : 'release',
    selector: `voice/${stand}/development/${role}`,
    alias: stand,
    process: role,
    state: 'running',
    incident: null,
    releaseSha,
    unit: `${stand}-${role}.service`,
    pid: 1000,
    uptimeMs: 1000,
    restarts: 0,
    cpuUsageNSec: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  });
}

test('the stands one project splits its roles over are one group in the console', () => {
  const items = buildVisibleAppsItems(
    [
      standRow('voice-core-dev', 'api'),
      standRow('voice-core-dev', 'worker'),
      standRow('voice-frontends-dev', 'web'),
    ],
    { grouped: true },
  );
  const groups = items.filter((item) => item.kind === 'group');
  expect(groups).toHaveLength(1);
  const group = groups[0];
  expect(group?.kind === 'group' ? group.group.rows.map((row) => row.unit) : []).toEqual([
    'voice-core-dev-api.service',
    'voice-core-dev-worker.service',
    'voice-frontends-dev-web.service',
  ]);
});

test('released deployments of one project keep one group per alias', () => {
  const released = 'a'.repeat(40);
  const items = buildVisibleAppsItems(
    [
      standRow('voice-core', 'api', released),
      standRow('voice-core', 'worker', released),
      standRow('voice-frontends', 'web', released),
      standRow('voice-frontends', 'admin', released),
    ],
    { grouped: true },
  );
  expect(items.filter((item) => item.kind === 'group')).toHaveLength(2);
});
