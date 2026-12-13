import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseActor } from '../../src/release-actor.ts';
import { createDefaultAppsUnitController } from '../src/apps/console-unit-controller.ts';
import { appsControlJournal } from '../src/apps-control/journal.ts';
import { DevStandDeclarationGone } from '../src/apps-control/methods.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';

const tempRoot = temporaryRoots();
const OPERATOR: ReleaseActor = { kind: 'human', name: 'operator' };

async function node() {
  const root = await tempRoot('devkit-stand-withdraw-');
  const unitDir = path.join(root, 'systemd');
  const policyDir = path.join(root, 'policy');
  const stateRoot = path.join(root, 'state');
  for (const dir of [unitDir, policyDir, stateRoot])
    await mkdir(dir, { recursive: true });
  const policyFile = path.join(policyDir, 'dev-stands.json');
  await writeFile(
    policyFile,
    JSON.stringify({
      schema: 'node-dev-stands-policy/v1',
      autoPark: { enabled: false, defaultIdleAfterSeconds: 7200 },
      permanentServices: {
        projects: [],
        units: ['shop-dev-api.service', 'keep-dev-web.service'],
        processes: [],
      },
      stands: [
        /* Its unit is gone: the node reads it as `missing`. */
        {
          id: 'shop-dev',
          projectId: 'shop',
          projectRoot: '/srv/shop',
          roles: [{ kind: 'systemd', id: 'api', unit: 'shop-dev-api.service' }],
        },
        /* Its roles are the units installed for it. */
        { id: 'lab-dev', projectId: 'lab', projectRoot: '/srv/lab' },
        {
          id: 'keep-dev',
          projectId: 'keep',
          projectRoot: '/srv/keep',
          roles: [{ kind: 'systemd', id: 'web', unit: 'keep-dev-web.service' }],
        },
      ],
    }),
  );
  await writeFile(
    path.join(unitDir, 'lab-dev-worker.service'),
    ownedByStand(
      ['[Unit]', 'Description=Lab worker', '[Service]', 'ExecStart=/bin/true'],
      'lab-dev',
      'worker',
      '/srv/lab',
    ).contents,
  );
  const systemctl: string[][] = [];
  const controller = createDefaultAppsUnitController('linux', {
    systemdUnitDir: unitDir,
    policyDir,
    stateRoot,
    actor: OPERATOR,
    env: {},
    /* None of these stands has a repository on this machine. */
    controlStand: async () => {
      throw new DevStandDeclarationGone('no stand declaration');
    },
    runSystemctl: async (args) => {
      systemctl.push([...args]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  });
  const declared = async () => {
    const document = JSON.parse(await readFile(policyFile, 'utf8'));
    return {
      stands: document.stands.map((stand: { id: string }) => stand.id),
      permanentUnits: document.permanentServices.units,
    };
  };
  return { controller, systemctl, declared, stateRoot };
}

test('removing a stand whose units are already gone withdraws its declaration and nothing else', async () => {
  const { controller, systemctl, declared, stateRoot } = await node();

  const removed = await controller({
    action: 'remove',
    units: ['shop-dev-api.service'],
    target: {
      kind: 'dev-stand',
      id: 'shop-dev',
      roles: ['api'],
      units: ['shop-dev-api.service'],
    },
  });
  expect(removed).toEqual({ status: 'ok' });
  /* Nothing to stop: the service manager is not asked. */
  expect(systemctl).toEqual([]);
  expect(await declared()).toEqual({
    stands: ['lab-dev', 'keep-dev'],
    permanentUnits: ['keep-dev-web.service'],
  });
  /* The replaced revision is kept in the node's policy history. */
  expect(
    (await readdir(path.join(stateRoot, 'node-policy-history'))).some((name) =>
      name.endsWith('-dev-stands.json'),
    ),
  ).toBe(true);

  /* A unit nobody declares and nobody installed is still refused. */
  const ghost = await controller({ action: 'remove', units: ['ghost-dev-api.service'] });
  expect(ghost.status).toBe('failed');
  expect(ghost.detail).toContain('owned unit file not found');
  expect((await declared()).stands).toEqual(['lab-dev', 'keep-dev']);

  const journal = await appsControlJournal(stateRoot).read();
  if (journal.status !== 'ok') throw new Error(`journal ${journal.status}`);
  expect(
    journal.records.map((record) => [record.phase, record.target.id, record.outcome]),
  ).toEqual([
    ['requested', 'shop-dev', null],
    ['finished', 'shop-dev', 'ok'],
    ['requested', 'ghost-dev-api.service', null],
    ['finished', 'ghost-dev-api.service', 'failed'],
  ]);
});

test('removing the last unit of a stand that takes its roles from its units withdraws the stand', async () => {
  const { controller, systemctl, declared } = await node();
  const removed = await controller({
    action: 'remove',
    units: ['lab-dev-worker.service'],
  });
  expect(removed).toEqual({ status: 'ok' });
  expect(systemctl[0]).toEqual(['stop', '--', 'lab-dev-worker.service']);
  expect((await declared()).stands).toEqual(['shop-dev', 'keep-dev']);
});
