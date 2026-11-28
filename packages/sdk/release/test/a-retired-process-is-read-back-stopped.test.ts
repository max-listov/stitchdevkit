import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import {
  readDeploymentRetirement,
  retireDeployment,
} from '../src/deployment/retirement.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import type { CapturedCommand, StageCaptureInput } from '../src/engine/command.ts';
import { readHostAppsCatalog } from '../src/host-apps/catalog.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import {
  PM2_SCOPE_FIXTURE_SHA,
  writePm2ScopeFixtureManifest,
} from './fixtures/pm2-scope-catalog.ts';
import { scopedCaptureInventory } from './fixtures/pm2-scoped-capture.ts';

/*
 * A stop command that exited zero is a request. The retirement records "processes" as done,
 * and cleanup then hands the preview's port to the next run, so the step must end only when
 * the manager's own state says the process is gone — PM2's list without the name, the unit
 * inactive — and refuse by name when it does not.
 */

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'preview-shop',
  deploymentId: 'primary',
  environment: 'preview-run-1',
};

const budget = {
  lifecycle: 'continuous',
  criticality: 'critical',
  probes: [],
  resourceBudget: { memoryMb: 128, cpuPercent: 25 },
};

async function node(
  target: Record<string, unknown>,
  adapters: string[] = ['systemd', 'pm2'],
) {
  const root = await tempRoot('devkit-retire-barrier-');
  const stateRoot = path.join(root, 'state');
  await mkdir(stateRoot, { recursive: true });
  const profileFile = path.join(root, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      adapters,
      nodeId: 'test-node',
      environment: 'production',
      stateRoot,
    })}\n`,
  );
  const catalogFile = path.join(stateRoot, 'catalog.json');
  await writeFile(
    catalogFile,
    `${JSON.stringify(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [
          {
            identity,
            runtimeRoot: path.join(root, 'runtime'),
            targets: [{ id: 'api', ...budget, ...target }],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: '2026-10-13T00:00:00.000Z',
          },
        ],
      }),
    )}\n`,
  );
  const deployment = (await readHostAppsCatalog(catalogFile)).deployments[0];
  if (!deployment) throw new Error('Fixture deployment absent');
  let releaseRoot = '';
  if (target.kind === 'pm2') {
    releaseRoot = (
      await writePm2ScopeFixtureManifest({
        runtimeRoot: deployment.runtimeRoot,
        identity,
        targets: deployment.targets,
      })
    ).releaseRoot;
  }
  return { profileFile, stateRoot, catalogFile, releaseRoot };
}

/** Answers each command by its first words; everything else exits zero and says nothing. */
function answering(answers: Record<string, string>) {
  const commands: string[] = [];
  const capture = async (input: StageCaptureInput): Promise<CapturedCommand> => {
    const line = [input.command, ...input.args].join(' ');
    commands.push(line);
    const key = Object.keys(answers).find((prefix) => line.startsWith(prefix));
    return { exitCode: 0, stdout: key ? (answers[key] ?? '') : '', stderr: '' };
  };
  return { capture, commands };
}

const stillListed = (releaseRoot: string) =>
  JSON.stringify([
    {
      name: 'preview-shop-api',
      pid: 4242,
      pm_id: 0,
      monit: {},
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 1,
        DEVKIT_RELEASE_SHA: PM2_SCOPE_FIXTURE_SHA,
        DEVKIT_RELEASE_ROOT: releaseRoot,
      },
    },
  ]);

describe('a retired process is read back stopped', () => {
  const pm2Target = { kind: 'pm2', processName: 'preview-shop-api' };

  test('PM2: the step ends when the list no longer has the name', async () => {
    const paths = await node(pm2Target);
    const { capture, commands } = answering({ 'pm2 jlist': '[]' });
    const driver = await createInstalledDeploymentRetirementDriver({
      ...paths,
      capture,
      pm2Inventory: scopedCaptureInventory(capture),
    });
    await driver.stopProcesses(identity);
    expect(commands).toEqual(['pm2 jlist']);
  });

  test('PM2: a name still listed after delete is refused, not recorded stopped', async () => {
    const paths = await node(pm2Target);
    const { capture } = answering({ 'pm2 jlist': stillListed(paths.releaseRoot) });
    const driver = await createInstalledDeploymentRetirementDriver({
      ...paths,
      capture,
      pm2Inventory: scopedCaptureInventory(capture),
    });
    await expect(driver.stopProcesses(identity)).rejects.toThrow(
      'deployment-retire-stop-unverified',
    );
  });

  const unitTarget = {
    kind: 'systemd',
    unit: 'preview-shop.service',
    operator: { app: 'preview-shop', process: 'api', log: { kind: 'journal' } },
  };

  test('systemd: the step ends when the unit reads inactive after the stop', async () => {
    const paths = await node(unitTarget);
    const { capture, commands } = answering({
      'systemctl show preview-shop.service --property=LoadState': 'loaded\n',
      'systemctl show preview-shop.service --property=ActiveState': 'inactive\n',
    });
    const driver = await createInstalledDeploymentRetirementDriver({
      ...paths,
      capture,
      pm2Inventory: scopedCaptureInventory(capture),
    });
    await driver.stopProcesses(identity);
    expect(commands).toEqual([
      'systemctl show preview-shop.service --property=LoadState --value',
      'systemctl stop preview-shop.service',
      'systemctl show preview-shop.service --property=ActiveState --value',
    ]);
  });

  test('systemd: a unit still active after the stop is refused by name', async () => {
    const paths = await node(unitTarget);
    const { capture } = answering({
      'systemctl show preview-shop.service --property=LoadState': 'loaded\n',
      'systemctl show preview-shop.service --property=ActiveState': 'deactivating\n',
    });
    const driver = await createInstalledDeploymentRetirementDriver({
      ...paths,
      capture,
      pm2Inventory: scopedCaptureInventory(capture),
    });
    await expect(driver.stopProcesses(identity)).rejects.toThrow(
      'deployment-retire-stop-unverified: preview-shop.service is deactivating after stop',
    );
  });

  test('PM2 without its adapter is refused by name, and the deployment keeps what it holds', async () => {
    const paths = await node(pm2Target, ['systemd']);
    await reserveFixtureDeploymentPort({
      stateRoot: paths.stateRoot,
      identity,
      variable: 'PORT',
      range: { from: 41_000, to: 41_010 },
    });
    const { capture, commands } = answering({
      'pm2 jlist': stillListed(paths.releaseRoot),
    });
    const driver = await createInstalledDeploymentRetirementDriver({
      ...paths,
      capture,
      pm2Inventory: scopedCaptureInventory(capture),
    });
    await expect(driver.stopProcesses(identity)).rejects.toThrow(
      'deployment-retire-stop-unsupported: preview-shop-api is supervised by PM2 and this node has no pm2 adapter',
    );
    /* Nothing was asked of a PM2 this node does not run. */
    expect(commands).toEqual([]);
    const record = await retireDeployment({
      stateRoot: paths.stateRoot,
      identity,
      reason: 'preview expired',
      driver,
    });
    /* The record stops where the process could not, and no later step ran. */
    expect(record.stoppedAt).toBe('processes');
    expect(record.completed).toEqual(['route']);
    expect(record.detail).toContain('deployment-retire-stop-unsupported');
    expect(record.releasedPorts).toEqual([]);
    expect(await readDeploymentRetirement(paths.stateRoot, identity)).toMatchObject({
      stoppedAt: 'processes',
      completedAt: null,
    });
    expect((await readDeploymentReservations(paths.stateRoot)).reservations).toHaveLength(
      1,
    );
    expect(
      (await readHostAppsCatalog(paths.catalogFile)).deployments.map(
        (entry) => entry.identity.deploymentId,
      ),
    ).toEqual(['primary']);
  });
});
