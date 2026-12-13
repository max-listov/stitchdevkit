import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseActor } from '../../src/release-actor.ts';
import { createDefaultAppsUnitController } from '../src/apps/console-unit-controller.ts';
import type {
  AppsControlAction,
  AppsControlTarget,
} from '../src/apps-control/contract.ts';
import { DevStandDeclarationGone } from '../src/apps-control/methods.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';

const tempRoot = temporaryRoots();
const OPERATOR: ReleaseActor = { kind: 'human', name: 'operator' };

interface StandCall {
  root: string;
  roles: readonly string[];
  action: AppsControlAction;
  surface: string;
}

/*
 * The console has no second way to act on what DevKit owns: a stand's units are started, stopped,
 * restarted and removed by the stand's own method in the root it is declared in, so the stand's
 * dependency order, pause guard and refusals hold whichever key asked. The service manager is
 * reached directly only for the units a removal takes off one by one.
 */
async function node(options: { declarationGone?: boolean } = {}) {
  const root = await tempRoot('devkit-console-stand-method-');
  const unitDir = path.join(root, 'systemd');
  const policyDir = path.join(root, 'policy');
  const stateRoot = path.join(root, 'state');
  for (const dir of [unitDir, policyDir, stateRoot])
    await mkdir(dir, { recursive: true });
  for (const role of ['api', 'web']) {
    await writeFile(
      path.join(unitDir, `shop-dev-${role}.service`),
      ownedByStand(
        ['[Unit]', `Description=Shop ${role}`, '[Service]', 'ExecStart=/bin/true'],
        'shop-dev',
        role,
        '/srv/shop',
      ).contents,
    );
  }
  await writeFile(
    path.join(policyDir, 'dev-stands.json'),
    JSON.stringify({
      schema: 'node-dev-stands-policy/v1',
      autoPark: { enabled: false, defaultIdleAfterSeconds: 7200 },
      stands: [
        {
          id: 'shop-dev',
          projectId: 'shop',
          projectRoot: '/srv/shop',
          roles: [
            { kind: 'systemd', id: 'api', unit: 'shop-dev-api.service' },
            { kind: 'systemd', id: 'web', unit: 'shop-dev-web.service' },
            /* Declared, its unit gone: still the stand's. */
            { kind: 'systemd', id: 'worker', unit: 'shop-dev-worker.service' },
          ],
        },
      ],
    }),
  );
  const standCalls: StandCall[] = [];
  const processCalls: { name: string; action: AppsControlAction }[] = [];
  const systemctl: string[][] = [];
  const controller = createDefaultAppsUnitController('linux', {
    systemdUnitDir: unitDir,
    policyDir,
    stateRoot,
    actor: OPERATOR,
    env: {},
    controlStand: async (input) => {
      if (options.declarationGone)
        throw new DevStandDeclarationGone('no stand declaration');
      standCalls.push({
        root: input.root,
        roles: input.roles,
        action: input.action,
        surface: input.surface,
      });
      return { status: 'ok' };
    },
    controlProcess: async (input) => {
      processCalls.push({ name: input.name, action: input.action });
      return { status: 'ok' };
    },
    runSystemctl: async (args) => {
      systemctl.push([...args]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  });
  const stand = (units: readonly string[]): AppsControlTarget => ({
    kind: 'dev-stand',
    id: 'shop',
    roles: [],
    units: [...units],
  });
  return { controller, standCalls, processCalls, systemctl, stand };
}

const LIFE: readonly AppsControlAction[] = ['stop', 'start', 'restart'];

test('a stand role is stopped, started and restarted by the stand, in its root', async () => {
  const { controller, standCalls, systemctl, stand } = await node();
  for (const action of LIFE) {
    const units = ['shop-dev-api.service'];
    expect(await controller({ action, units, target: stand(units) })).toEqual({
      status: 'ok',
    });
  }
  expect(standCalls).toEqual(
    LIFE.map((action) => ({
      root: '/srv/shop',
      roles: ['api'],
      action,
      surface: 'apps-console',
    })),
  );
  expect(systemctl).toEqual([]);
});

test('removing every unit of a stand removes the stand; removing some takes those units off', async () => {
  const { controller, standCalls, systemctl, stand } = await node();
  const all = ['shop-dev-api.service', 'shop-dev-web.service', 'shop-dev-worker.service'];
  expect(await controller({ action: 'remove', units: all, target: stand(all) })).toEqual({
    status: 'ok',
  });
  expect(standCalls.map((call) => [call.action, call.roles])).toEqual([
    ['remove', ['api', 'web', 'worker']],
  ]);
  expect(systemctl).toEqual([]);

  const some = ['shop-dev-web.service'];
  expect(
    (await controller({ action: 'remove', units: some, target: stand(some) })).status,
  ).toBe('ok');
  expect(standCalls).toHaveLength(1);
  expect(systemctl[0]).toEqual(['stop', '--', 'shop-dev-web.service']);
});

test('a stand whose declaration is gone can be removed by its units, not started', async () => {
  const { controller, systemctl, stand } = await node({ declarationGone: true });
  const units = [
    'shop-dev-api.service',
    'shop-dev-web.service',
    'shop-dev-worker.service',
  ];
  const started = await controller({ action: 'start', units, target: stand(units) });
  expect(started.status).toBe('failed');
  expect(started.detail).toContain('dev-stand-declaration-missing');
  expect(systemctl).toEqual([]);

  expect(
    (await controller({ action: 'remove', units, target: stand(units) })).status,
  ).toBe('ok');
  expect(systemctl[0]).toEqual([
    'stop',
    '--',
    'shop-dev-api.service',
    'shop-dev-web.service',
  ]);
});

test('a unit no stand owns or declares is refused before anything runs', async () => {
  const { controller, standCalls, systemctl, stand } = await node();
  const units = ['shop-dev-api.service', 'stray-dev.service'];
  const refused = await controller({ action: 'stop', units, target: stand(units) });
  expect(refused.status).toBe('failed');
  expect(refused.detail).toContain('stray-dev.service belong to no stand');
  expect(standCalls).toEqual([]);
  expect(systemctl).toEqual([]);
});

test('a quick run is controlled by its lifecycle, by name', async () => {
  const { controller, processCalls, systemctl } = await node();
  const units = ['devkit-quick-demo.service'];
  const target: AppsControlTarget = {
    kind: 'quick-run',
    id: 'quick-demo',
    roles: [],
    units,
  };
  expect((await controller({ action: 'stop', units, target })).status).toBe('ok');
  expect(processCalls).toEqual([{ name: 'devkit-quick-demo', action: 'stop' }]);
  expect(systemctl).toEqual([]);
});
