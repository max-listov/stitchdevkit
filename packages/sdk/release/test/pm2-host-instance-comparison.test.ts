import { expect, test } from 'bun:test';
import {
  type Pm2HostProcess,
  samePm2HostInstance,
} from '../src/host-apps/pm2/process.ts';

function row(overrides: Partial<Pm2HostProcess['pm2_env']> & { pid?: number } = {}) {
  const { pid, ...env } = overrides;
  return {
    name: 'api',
    pid: pid ?? 4_321,
    pm_id: 3,
    monit: { memory: 1_000, cpu: 1 },
    pm2_env: { status: 'online', restart_time: 2, pm_uptime: 1_760_000_000_000, ...env },
  } satisfies Pm2HostProcess;
}

test('the same pid, restart count and start time is one PM2 run, whatever it is doing', () => {
  const before = row();
  const later = { ...row(), monit: { memory: 9_000, cpu: 40 } };
  expect(samePm2HostInstance(before, later)).toBeTrue();
});

test('a restart, a new start time or another pid is another run', () => {
  const before = row();
  expect(samePm2HostInstance(before, row({ restart_time: 3 }))).toBeFalse();
  expect(samePm2HostInstance(before, row({ pm_uptime: 1_760_000_000_001 }))).toBeFalse();
  expect(samePm2HostInstance(before, row({ pid: 4_322 }))).toBeFalse();
});

test('the same run under another PM2 id or name is another process', () => {
  const before = row();
  expect(samePm2HostInstance(before, { ...row(), pm_id: 4 })).toBeFalse();
  expect(samePm2HostInstance(before, { ...row(), name: 'worker' })).toBeFalse();
});
