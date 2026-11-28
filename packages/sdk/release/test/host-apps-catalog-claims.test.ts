import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import {
  defaultHostAppsCatalogFile,
  hostAppsCatalogFileFor,
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../src/host-apps/catalog.ts';

const tempRoot = temporaryRoots();

type Service =
  | { kind: 'systemd'; unit: string }
  | { kind: 'pm2'; processName: string }
  | { kind: 'docker'; containerName: string };

/** A manifest of one deployment whose only target is `service`, sealed at `releaseSha`. */
function deployment(input: {
  project: string;
  releaseSha: string;
  service: Service;
  /** The repository the checkout declares; absent for a manifest sealed before the field. */
  repositoryId?: string;
  deploymentId?: string;
}): ProductionRuntimeManifest {
  const deploymentId = input.deploymentId ?? 'api';
  const common = {
    id: deploymentId,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
  };
  const target =
    input.service.kind === 'systemd'
      ? {
          ...common,
          kind: 'systemd',
          unit: input.service.unit,
          operator: {
            app: input.project,
            process: deploymentId,
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'f'.repeat(64),
              executable: 'dist/server.js',
              cwd: 'apps/api',
              environmentFile: 'runtime/systemd/api.environment',
              policy: {
                memoryHigh: 'memory-max',
                memorySwap: 'disabled',
                tasksMax: 128,
                oomPolicy: 'stop',
                killMode: 'control-group',
                restart: { condition: 'on-failure', delayMs: 5_000 },
                startLimit: { intervalMs: 10_000, burst: 5 },
              },
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:3000/health',
                timeoutMs: 1_000,
              },
            },
          },
        }
      : input.service.kind === 'pm2'
        ? { ...common, kind: 'pm2', processName: input.service.processName }
        : { ...common, kind: 'docker', containerName: input.service.containerName };
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: input.project,
      deploymentId,
      environment: 'production',
    },
    ...(input.repositoryId === undefined ? {} : { repositoryId: input.repositoryId }),
    releaseSha: input.releaseSha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [target],
  });
}

async function fixture() {
  const root = await tempRoot('host-apps-claims-');
  return { root, catalogFile: path.join(root, 'catalog.json') };
}

/*
 * A row of the catalog is a deployment's claim on what its host runs. Registering a second
 * deployment under a service the first one holds hands the second the first's service: the first
 * one's next restart, rollback or retirement then acts on the second. The refusal names the service
 * and its holder, and writes nothing.
 */
test('a deployment cannot register a unit another deployment holds, and nothing is written', async () => {
  const { root, catalogFile } = await fixture();
  const shared: Service = { kind: 'systemd', unit: 'shared.service' };
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'alpha'),
    manifest: deployment({
      project: 'alpha',
      releaseSha: 'a'.repeat(40),
      service: shared,
    }),
  });
  const before = await readHostAppsCatalog(catalogFile);
  await expect(
    registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: path.join(root, 'beta'),
      manifest: deployment({
        project: 'beta',
        releaseSha: 'b'.repeat(40),
        service: shared,
      }),
    }),
  ).rejects.toThrow(
    'Host apps target already belongs to another deployment: systemd unit shared.service is alpha/api/production',
  );
  expect(await readHostAppsCatalog(catalogFile)).toEqual(before);
});

test('the same deployment registers its own unit again, and another deployment registers a different one', async () => {
  const { root, catalogFile } = await fixture();
  const service: Service = { kind: 'systemd', unit: 'alpha.service' };
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'alpha'),
    manifest: deployment({ project: 'alpha', releaseSha: 'a'.repeat(40), service }),
  });
  /* A later release of the holder is its own claim, not a foreign one. */
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'alpha'),
    manifest: deployment({ project: 'alpha', releaseSha: 'c'.repeat(40), service }),
  });
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'beta'),
    manifest: deployment({
      project: 'beta',
      releaseSha: 'b'.repeat(40),
      service: { kind: 'systemd', unit: 'beta.service' },
    }),
  });
  expect((await readHostAppsCatalog(catalogFile)).deployments).toHaveLength(2);
});

test("a unit a retained release can roll back to is still its deployment's", async () => {
  const { root, catalogFile } = await fixture();
  const runtimeRoot = path.join(root, 'alpha');
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot,
    manifest: deployment({
      project: 'alpha',
      releaseSha: 'a'.repeat(40),
      service: { kind: 'systemd', unit: 'old.service' },
    }),
  });
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot,
    manifest: deployment({
      project: 'alpha',
      releaseSha: 'c'.repeat(40),
      service: { kind: 'systemd', unit: 'new.service' },
    }),
  });
  await expect(
    registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: path.join(root, 'beta'),
      manifest: deployment({
        project: 'beta',
        releaseSha: 'b'.repeat(40),
        service: { kind: 'systemd', unit: 'old.service' },
      }),
    }),
  ).rejects.toThrow('systemd unit old.service is alpha/api/production');
});

for (const [name, service, claim] of [
  ['a PM2 process', { kind: 'pm2', processName: 'shared-api' }, 'PM2 process shared-api'],
  [
    'a container',
    { kind: 'docker', containerName: 'shared-worker' },
    'container shared-worker',
  ],
] satisfies Array<[string, Service, string]>)
  test(`${name} is a claim too`, async () => {
    const { root, catalogFile } = await fixture();
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot: path.join(root, 'alpha'),
      manifest: deployment({ project: 'alpha', releaseSha: 'a'.repeat(40), service }),
    });
    await expect(
      registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: path.join(root, 'beta'),
        manifest: deployment({ project: 'beta', releaseSha: 'b'.repeat(40), service }),
      }),
    ).rejects.toThrow(`${claim} is alpha/api/production`);
  });

/*
 * A repository is what a checkout declares, not what a deployment is. One repository can carry an
 * API and a worker, each with its own identity, service and release, and the catalog tells them
 * apart by deployment identity: neither the repository nor a process name is the key.
 */
test('two deployments of one repository stay two rows, each with its own service and release', async () => {
  const { root, catalogFile } = await fixture();
  const repositoryId = 'github.com/example/shop';
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'api'),
    manifest: deployment({
      project: 'shop',
      deploymentId: 'api',
      releaseSha: 'a'.repeat(40),
      repositoryId,
      service: { kind: 'pm2', processName: 'shop-api' },
    }),
  });
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'worker'),
    manifest: deployment({
      project: 'shop',
      deploymentId: 'worker',
      releaseSha: 'b'.repeat(40),
      repositoryId,
      service: { kind: 'pm2', processName: 'shop-worker' },
    }),
  });
  const rows = (await readHostAppsCatalog(catalogFile)).deployments;
  expect(
    Object.fromEntries(
      rows.map((row) => [row.identity.deploymentId, [row.repositoryId, row.releaseSha]]),
    ),
  ).toEqual({
    api: [repositoryId, 'a'.repeat(40)],
    worker: [repositoryId, 'b'.repeat(40)],
  });
  /* Releasing one does not touch the other, though they share the repository. */
  await registerHostAppsDeployment({
    catalogFile,
    runtimeRoot: path.join(root, 'api'),
    manifest: deployment({
      project: 'shop',
      deploymentId: 'api',
      releaseSha: 'c'.repeat(40),
      repositoryId,
      service: { kind: 'pm2', processName: 'shop-api' },
    }),
  });
  const after = (await readHostAppsCatalog(catalogFile)).deployments;
  expect(
    Object.fromEntries(after.map((row) => [row.identity.deploymentId, row.releaseSha])),
  ).toEqual({ api: 'c'.repeat(40), worker: 'b'.repeat(40) });
});

/*
 * A node's catalog lives under its state root, where the cleanup converges it and the operator
 * surface reads it. The release registers there, so the owner binding exists from the deploy on.
 */
test('a release joins the catalog under its node state root, whatever the platform keeps there', () => {
  const pm2 = deployment({
    project: 'alpha',
    releaseSha: 'a'.repeat(40),
    service: { kind: 'pm2', processName: 'alpha-api' },
  });
  const systemd = deployment({
    project: 'alpha',
    releaseSha: 'a'.repeat(40),
    service: { kind: 'systemd', unit: 'alpha.service' },
  });
  const state = '/Users/example-user/Library/Application Support/StitchDevKit/apps/state';
  expect(hostAppsCatalogFileFor({ nodeStateRoot: state, manifest: pm2 })).toBe(
    `${state}/catalog.json`,
  );
  expect(hostAppsCatalogFileFor({ nodeStateRoot: state, manifest: systemd })).toBe(
    `${state}/catalog.json`,
  );
});

test("with no node context a systemd deployment joins its machine's catalog and a PM2 deployment joins none", () => {
  const systemd = deployment({
    project: 'alpha',
    releaseSha: 'a'.repeat(40),
    service: { kind: 'systemd', unit: 'alpha.service' },
  });
  const pm2 = deployment({
    project: 'alpha',
    releaseSha: 'a'.repeat(40),
    service: { kind: 'pm2', processName: 'alpha-api' },
  });
  expect(hostAppsCatalogFileFor({ manifest: systemd })).toEndWith('/catalog.json');
  expect(hostAppsCatalogFileFor({ manifest: systemd })).toBe(
    defaultHostAppsCatalogFile(),
  );
  /* A machine that holds no node has no state to create on a deployer's behalf. */
  expect(hostAppsCatalogFileFor({ manifest: pm2 })).toBeNull();
});
