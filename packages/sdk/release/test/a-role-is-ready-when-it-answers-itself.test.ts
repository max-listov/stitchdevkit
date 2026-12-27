import { expect, test } from 'bun:test';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { restartDevStand, upDevStand } from '../src/dev-stand/lifecycle.ts';
import { readyDevStand } from '../src/dev-stand/overview.ts';
import { createMockHost, expectRefusalCode } from './fixtures/dev-stand-launcher-host.ts';

/*
 * An answer on the port of a role says that somebody listens there. These tests put another program
 * on that port, which answers every check with 200.
 */

const UNIT = 'own-web-dev.service';
const declaration = defineDevStand({
  id: 'own',
  roles: [
    {
      id: 'web',
      command: { executable: 'bun' },
      memoryPause: { mode: 'pausable', reason: 'dev' },
      readiness: { kind: 'http', url: 'http://127.0.0.1:3212/', timeoutMs: 5_000 },
    },
  ],
});

async function standHost(input: { stranger: boolean; own: readonly number[] | null }) {
  let clock = Date.parse('2026-12-07T08:00:00.000Z');
  const host = await createMockHost({
    /* The role listens for as long as its unit runs. */
    probePort: async () =>
      input.stranger ||
      ((input.own === null || input.own.length > 0) &&
        host.snapshots.get(UNIT)?.activeState === 'active')
        ? 'occupied'
        : 'free',
    listeningPorts: async () => (input.own === null ? null : [...input.own]),
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const request = {
    declaration,
    repoRoot: host.repoRoot,
    driver: host.driver,
    user: 'devuser',
  };
  const started = () =>
    host.systemctlCalls.filter(({ args }) =>
      ['start', 'restart', 'stop'].includes(args[0] ?? ''),
    );
  return { host, request, started };
}

test('a port another program holds refuses up and restart by its number and role, and nothing is stopped or started', async () => {
  const { request, started } = await standHost({ stranger: true, own: [] });
  for (const run of [upDevStand, restartDevStand]) {
    const refused = await run(request).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'dev-stand-port-taken' });
    expect(String(refused)).toContain('port 3212 of role "web"');
  }
  expect(started()).toEqual([]);
});

test('a port the role itself holds is no obstacle', async () => {
  const { request } = await standHost({ stranger: false, own: [3212] });
  for (let run = 0; run < 2; run += 1)
    expect((await upDevStand(request)).readyRoles).toEqual(['web']);
  expect((await restartDevStand(request)).up.readyRoles).toEqual(['web']);
});

test('an answer the role did not give does not make it ready', async () => {
  const { host, request } = await standHost({ stranger: false, own: [] });
  await expectRefusalCode(() => upDevStand(request), 'dev-stand-readiness-failed');
  const answer = await readyDevStand({ declaration, driver: host.driver });
  expect(answer.roles[0]).toMatchObject({
    ready: false,
    waitingOn: 'http://127.0.0.1:3212/ is answered by another program, not by the role',
  });
});

test('where the machine does not show whose the port is, nobody is accused', async () => {
  const { host, request } = await standHost({ stranger: false, own: null });
  for (let run = 0; run < 2; run += 1)
    expect((await upDevStand(request)).readyRoles).toEqual(['web']);
  const answer = await readyDevStand({ declaration, driver: host.driver });
  expect(answer.roles[0]).toMatchObject({ ready: true, waitingOn: null });
});

test('without root the advice is sudo, asked before anything is written', async () => {
  const { host } = await standHost({ stranger: false, own: [3212] });
  const stateRoot = path.join(host.root, 'untouched');
  await mkdir(stateRoot);
  const driver = createDefaultDevStandHostDriver({
    platform: 'linux',
    systemdUnitDir: '/etc/systemd/system',
    effectiveUid: () => 1000,
    policyDir: host.policyDir,
    stateRoot,
  });
  for (const command of ['apply', 'up', 'down', 'restart', 'remove']) {
    const refused = await runDevkitDev({
      cwd: host.repoRoot,
      args: [command],
      driver,
      skipDevkitCheck: true,
    }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'dev-stand-root-required' });
    expect(String(refused)).toContain('sudo');
  }
  expect(await readdir(stateRoot)).toEqual([]);
});
