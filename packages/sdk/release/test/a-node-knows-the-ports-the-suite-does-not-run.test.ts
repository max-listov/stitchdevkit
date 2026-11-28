import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import type { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

const tempRoot = temporaryRoots();
const operator: ReturnType<typeof createHostAppsOperator> = Object.create(null);

async function apps(stateRoot: string, args: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runHostAppsCli({
    args,
    operator,
    portStateRoot: async () => stateRoot,
    write: (value) => {
      stdout += value;
    },
    stderr: (value) => {
      stderr += value;
    },
  });
  return { exitCode, stdout, stderr };
}

test('a listener the suite does not run is recorded once, and the map names it', async () => {
  const stateRoot = await tempRoot('apps-occupy-');
  const occupy = [
    'occupy',
    '--name',
    'fleet-dashboard',
    '--port',
    '3090',
    '--reason',
    'fleet-dashboard frontend, started by PM2 outside the suite',
    '--permanence',
    'until-released',
    '--json',
  ];
  const first = await apps(stateRoot, occupy);
  expect(first.exitCode).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({ status: 'declared', changed: true });
  const again = await apps(stateRoot, occupy);
  expect(JSON.parse(again.stdout)).toMatchObject({ status: 'declared', changed: false });
  const map = await apps(stateRoot, ['ports']);
  expect(map.exitCode).toBe(0);
  expect(map.stdout).toContain('3090  occupant    fleet-dashboard · until-released');
});

test('a port a deployment holds cannot be declared held by something else', async () => {
  const stateRoot = await tempRoot('apps-occupy-held-');
  const reservation = await reserveFixtureDeploymentPort({
    stateRoot,
    identity: {
      schemaVersion: 1,
      projectId: 'shop',
      deploymentId: 'primary',
      environment: 'production',
    },
    variable: 'PORT',
    profile: 'production',
  });
  if (reservation.status !== 'reserved') throw new Error('the fixture holds no port');
  const refused = await apps(stateRoot, [
    'occupy',
    '--name',
    'intruder',
    '--port',
    String(reservation.reservation.port),
    '--reason',
    'something else',
    '--permanence',
    'permanent',
    '--json',
  ]);
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    status: 'refused',
    reason: 'port-held-by-deployment',
  });
});
