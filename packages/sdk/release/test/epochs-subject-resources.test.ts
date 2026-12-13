import { describe, expect, test } from 'bun:test';
import { processResources } from '../src/epochs/resources.ts';
import type { EpochSubject } from '../src/epochs/subject.ts';
import { createEpochHost } from './epochs-host-fixture.ts';

describe('process resources of the manifest', () => {
  test('rows come from systemd and unread target kinds are named, never zero', async () => {
    const fixture = await createEpochHost();
    const subject: EpochSubject = {
      ...fixture.subject,
      systemdTargets: [
        {
          id: 'api',
          unit: 'sample-api.service',
          log: { kind: 'file', relativePath: 'logs/api-out.log' },
        },
        { id: 'worker', unit: 'w.service', log: null },
      ],
      unreadTargets: fixture.subject.unreadTargets.concat({
        id: 'cache',
        kind: 'docker',
      }),
    };
    const resources = processResources({
      systemd: {
        rows: [
          {
            target: 'api',
            processName: 'sample-api.service',
            state: 'active',
            pid: 4242,
            restarts: 2,
            uptimeMs: 24 * 3600 * 1000,
            memoryBytes: 1_048_576,
            cpuPercent: null,
            releaseSha: fixture.subject.releaseSha,
          },
        ],
        unavailable: [{ target: 'worker', reason: 'systemd-unit-not-loaded' }],
      },
      subject,
    });
    expect(resources.rows).toHaveLength(1);
    expect(resources.rows[0]?.target).toBe('api');
    expect(resources.unavailable).toEqual([
      { target: 'worker', reason: 'systemd-unit-not-loaded' },
      { target: 'cache', reason: 'docker-resources-not-read' },
    ]);
  });
});
