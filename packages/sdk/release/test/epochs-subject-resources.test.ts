import { describe, expect, test } from 'bun:test';
import { processResources, readPm2Processes } from '../src/epochs/resources.ts';
import { createEpochHost } from './epochs-host-fixture.ts';

const NOW = new Date('2026-10-05T00:00:00.000Z');

describe('process resources of the manifest', () => {
  test('rows come from PM2 by process name, with uptime from the start time', async () => {
    const fixture = await createEpochHost();
    const pm2 = await fixture.host().readPm2();
    const resources = processResources({
      pm2,
      systemd: { rows: [], unavailable: [] },
      subject: fixture.subject,
      now: NOW,
    });
    expect(resources.rows).toEqual([
      {
        target: 'api',
        processName: 'sample-api',
        state: 'online',
        pid: 4242,
        restarts: 2,
        uptimeMs: 24 * 3600 * 1000,
        memoryBytes: 1_048_576,
        cpuPercent: 3,
        releaseSha: fixture.subject.releaseSha,
      },
    ]);
  });

  test('a missing process, an unreadable manager and unread target kinds are named, never zero', async () => {
    const fixture = await createEpochHost();
    const subject = {
      ...fixture.subject,
      systemdTargets: [{ id: 'worker', unit: 'w.service', logRelativePath: null }],
      unreadTargets: fixture.subject.unreadTargets.concat({
        id: 'cache',
        kind: 'docker',
      }),
    };
    const missing = processResources({
      pm2: { status: 'ok', processes: [], rejectedNames: [] },
      systemd: {
        rows: [],
        unavailable: [{ target: 'worker', reason: 'systemd-unit-not-loaded' }],
      },
      subject,
      now: NOW,
    });
    expect(missing.rows).toEqual([]);
    expect(missing.unavailable).toEqual([
      { target: 'api', reason: 'pm2-process-missing' },
      { target: 'worker', reason: 'systemd-unit-not-loaded' },
      { target: 'cache', reason: 'docker-resources-not-read' },
    ]);
    const unreadable = processResources({
      pm2: { status: 'unavailable', reason: 'nonzero-exit' },
      systemd: { rows: [], unavailable: [] },
      subject: fixture.subject,
      now: NOW,
    });
    expect(unreadable.unavailable).toEqual([
      { target: 'api', reason: 'pm2-nonzero-exit' },
    ]);
  });

  test('the PM2 reader maps a failing command to an unavailable read with its reason', async () => {
    const read = await readPm2Processes({
      capture: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    });
    expect(read).toEqual({ status: 'unavailable', reason: 'nonzero-exit' });
  });
});
