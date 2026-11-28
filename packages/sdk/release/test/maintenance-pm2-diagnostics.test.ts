import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  maintenanceFailureHead,
  maintenancePm2Diagnostics,
} from './fixtures/maintenance-pm2-diagnostics.ts';

const roots = temporaryRoots();
test('a failing fixture retains bounded native stderr and process counters without copying environment', async () => {
  const root = await roots('pm2-failure-diagnostic-');
  await mkdir(path.join(root, 'logs'));
  await writeFile(
    path.join(root, 'logs/maintenance-web.err'),
    `${'x'.repeat(10000)}\nEADDRINUSE: port already in use\n`,
  );
  await writeFile(path.join(root, 'pm2.log'), 'web exited1, restarting');
  const report = await maintenancePm2Diagnostics({
    stateRoot: root,
    daemonRoot: root,
    fault: 'wrong-adoption',
    ports: { backend: 3456, web: 3457 },
    names: ['maintenance-web'],
    listing: JSON.stringify([
      {
        name: 'maintenance-web',
        pid: 42,
        pm2_env: {
          status: 'online',
          restart_time: 1,
          pm_uptime: 1000,
          exit_code: 1,
          ENV_SECRET: 'do-not-copy-environment',
        },
      },
      { name: 'foreign-app', pid: 43, pm2_env: { status: 'online' } },
    ]),
  });
  expect(report).toContain('EADDRINUSE: port already in use');
  expect(report).toContain('"restart_time":1');
  expect(report).toContain('web exited1, restarting');
  expect(report).not.toContain('do-not-copy-environment');
  expect(report).not.toContain('foreign-app');
  expect(report.length).toBeLessThan(6000);
  expect(report.slice(0, 700)).toContain('EADDRINUSE: port already in use');
});

/* A daemon-drift failure under release load once kept only the PM2 dump and a stack in its head. */
test('a failing case names the assertion and the engine refusal before anything else', () => {
  const cause = new Error(
    'expect(received).toContain(expected)\n\nExpected to contain: "pm2-maintenance-scope-changed"',
  );
  const head = maintenanceFailureHead(cause, {
    stdout: `${'progress line\n'.repeat(200)}→ refused: pm2-maintenance-quiescence: maintenance-backend restarted\n`,
    stderr: 'error: Fixture retains stopped registrations for exact rejection evidence\n',
  });
  expect(head).toStartWith('expect(received).toContain(expected); engine said: ');
  expect(head).toContain('pm2-maintenance-quiescence: maintenance-backend restarted');
  expect(head).not.toContain('progress line');
  expect(head.length).toBeLessThan(1024);
  expect(maintenanceFailureHead('boom', null)).toBe('boom; the engine was not asked');
});
