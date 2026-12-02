import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { retireScopedPm2Processes } from '../src/deployment/retirement-pm2.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import {
  generationWireServices,
  prepareWireServiceSocket,
} from '../src/node/service/wire-service-generation.ts';
import {
  PM2_SCOPE_FIXTURE_SHA,
  writePm2ScopeFixtureManifest,
} from './fixtures/pm2-scope-catalog.ts';
import { scopedCaptureInventory } from './fixtures/pm2-scoped-capture.ts';
import { createWireStand, WIRE } from './fixtures/pm2-wire-stand.ts';

async function retirementStand() {
  const f = await createWireStand();
  const a = await f.candidate(PM2_SCOPE_FIXTURE_SHA);
  const [wire] = await generationWireServices(a.context, 'fixture-api', a.binding);
  if (!wire) throw new Error('Wire binding missing');
  await prepareWireServiceSocket(wire);
  const server = createServer((connection) => connection.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(wire.socketPath, resolve);
  });
  await chmod(wire.socketPath, 0o600);
  await f.driver.publish(wire, [wire.fence]);
  const identity = {
    schemaVersion: 1,
    projectId: 'fixture',
    deploymentId: 'primary',
    environment: 'test',
  };
  const targets = [
    {
      id: 'api',
      kind: 'pm2',
      processName: 'fixture-api',
      lifecycle: 'continuous',
      criticality: 'critical',
      probes: [],
      resourceBudget: { memoryMb: 128, cpuPercent: 25 },
    },
  ];
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity,
        runtimeRoot: f.runtimeRoot,
        targets,
        routes: [],
        releases: [],
        ownedSystemdTargets: [],
        registeredAt: new Date().toISOString(),
      },
    ],
  });
  const deployment = catalog.deployments[0];
  if (!deployment) throw new Error('Deployment missing');
  await writePm2ScopeFixtureManifest({
    runtimeRoot: f.runtimeRoot,
    identity: deployment.identity,
    targets: deployment.targets,
  });
  await f.save(a.binding);
  await mkdir(f.owned.profile.stateRoot, { recursive: true });
  const catalogFile = path.join(f.owned.profile.stateRoot, 'catalog.json');
  await writeFile(catalogFile, JSON.stringify(catalog));
  let present = true;
  let foreign = false;
  const deletes: string[][] = [];
  const capture: StageCapture = async (input) => {
    if (input.args[0] === 'jlist')
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify(
          present
            ? [
                {
                  name: 'fixture-api',
                  pid: 42,
                  pm_id: 7,
                  monit: {},
                  pm2_env: {
                    status: 'online',
                    pm_uptime: 1,
                    restart_time: 0,
                    DEVKIT_RELEASE_SHA: foreign ? 'f'.repeat(40) : a.context.sha,
                    DEVKIT_RELEASE_ROOT: a.context.releaseRoot,
                  },
                },
              ]
            : [],
        ),
      };
    if (input.args[0] !== 'delete') throw new Error('Unexpected command');
    deletes.push(input.args);
    present = false;
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const input = {
    identity: deployment.identity,
    runtimeRoot: f.runtimeRoot,
    catalogFile,
    command: 'pm2',
    capture,
    inventory: scopedCaptureInventory(capture),
    wireServiceDriver: f.driver,
    nodeProfileFile: f.owned.paths.profileFile,
  };
  return {
    f,
    a,
    wire,
    server,
    input,
    deletes,
    makeForeign() {
      foreign = true;
    },
  };
}

test('retire retries withdrawal after PM2 deletion without a remaining row', async () => {
  const s = await retirementStand();
  try {
    await expect(
      retireScopedPm2Processes({
        ...s.input,
        wireServiceDriver: {
          ...s.f.driver,
          async withdraw() {
            throw new Error('fixture-withdraw-failure');
          },
        },
      }),
    ).rejects.toThrow('wire-service-withdrawal-failed');
    expect(s.deletes).toEqual([['delete', '7']]);
    expect(await s.f.readDeclaration()).toContain(s.wire.socketPath);
    await retireScopedPm2Processes(s.input);
    expect(
      await Bun.file(path.join(s.f.owned.paths.serviceRoot, `${WIRE.id}.json`)).exists(),
    ).toBeFalse();
    await retireScopedPm2Processes(s.input);
    expect(s.deletes).toHaveLength(1);
  } finally {
    await new Promise<void>((resolve) => s.server.close(() => resolve()));
  }
});

test('retire refuses altered output proof and a different live binding before deletion', async () => {
  const s = await retirementStand();
  try {
    const file = path.join(s.a.context.releaseRoot, 'wire/app.js');
    const before = await readFile(file, 'utf8');
    const publication = await s.f.readDeclaration();
    await writeFile(file, `${before}\n// tampered immutable output\n`);
    /* The refusal names the tree that moved and what a runtime writing inside it declares. */
    await expect(retireScopedPm2Processes(s.input)).rejects.toThrow(
      /^pm2-predecessor-binding-unproven: \S+; output tree changed since activation: wire in \S+; a runtime that writes inside a declared output declares that path in runtimeStatePaths$/,
    );
    expect(s.deletes).toHaveLength(0);
    await writeFile(file, before);
    s.makeForeign();
    await expect(retireScopedPm2Processes(s.input)).rejects.toThrow('binding-changed');
    expect(s.deletes).toHaveLength(0);
    expect(await s.f.readDeclaration()).toBe(publication);
  } finally {
    await new Promise<void>((resolve) => s.server.close(() => resolve()));
  }
});

test('retire preflights node policy and foreign Wire ownership before deleting a process', async () => {
  const s = await retirementStand();
  try {
    await expect(
      retireScopedPm2Processes({
        ...s.input,
        wireServiceDriver: {
          ...s.f.driver,
          check: async () => ({
            schema: 'node-wire-service/v1',
            status: 'not-declared',
            detail: 'fixture missing policy',
          }),
        },
      }),
    ).rejects.toThrow('wire-service-publication-not-declared');
    expect(s.deletes).toHaveLength(0);
    const b = await s.f.candidate('b'.repeat(40), '2');
    const [wireB] = await generationWireServices(b.context, 'fixture-api', b.binding);
    if (!wireB) throw new Error('Successor missing');
    const foreign = {
      ...wireB,
      socketPath: s.wire.socketPath,
      fence: { ...wireB.fence, socketPath: s.wire.socketPath },
    };
    await s.f.driver.publish(foreign, [s.wire.fence, foreign.fence]);
    const publication = await s.f.readDeclaration();
    await expect(retireScopedPm2Processes(s.input)).rejects.toThrow(
      'wire-service-binding-changed',
    );
    expect(s.deletes).toHaveLength(0);
    expect(await s.f.readDeclaration()).toBe(publication);
  } finally {
    await new Promise<void>((resolve) => s.server.close(() => resolve()));
  }
});
