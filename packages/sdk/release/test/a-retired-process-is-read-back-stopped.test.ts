import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { createInstalledDeploymentRetirementDriver } from '../src/deployment/retirement-driver.ts';
import type { CapturedCommand, StageCaptureInput } from '../src/engine/command.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';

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

async function node(target: Record<string, unknown>) {
  const root = await tempRoot('devkit-retire-barrier-');
  const stateRoot = path.join(root, 'state');
  await mkdir(stateRoot, { recursive: true });
  const profileFile = path.join(root, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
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
  return { profileFile, stateRoot, catalogFile };
}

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

describe('a retired process is read back stopped', () => {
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
    });
    await expect(driver.stopProcesses(identity)).rejects.toThrow(
      'deployment-retire-stop-unverified: preview-shop.service is deactivating after stop',
    );
  });
});
