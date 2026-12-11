import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readHostAppsCatalog } from '../src/host-apps/catalog.ts';
import type { HostAppsInstallInput } from '../src/host-apps/install/contract.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

const SHA_OLD = 'a'.repeat(40);
const SHA_CURRENT = 'b'.repeat(40);
const STAMP = '2026-12-01T10:00:00.000Z';

async function readCurrentVersion(): Promise<string> {
  return z
    .object({ version: z.string() })
    .parse(JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')))
    .version;
}

function pm2Target(id: string, processName: string) {
  return {
    id,
    kind: 'pm2',
    processName,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    operator: { app: 'example-app', process: id },
  };
}

function systemdTarget(id: string, unit: string) {
  return {
    id,
    kind: 'systemd',
    unit,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    operator: { app: 'example-app', process: id },
  };
}

function staticTarget(id: string) {
  return {
    id,
    kind: 'static',
    lifecycle: 'one-shot',
    criticality: 'non-critical',
    probes: [],
    serving: { root: 'dist', cleanUrls: false, immutablePrefixes: [] },
  };
}

function dockerTarget(id: string, containerName: string) {
  return {
    id,
    kind: 'docker',
    containerName,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 512, cpuPercent: 100 },
  };
}

function buildRoute(id: string, targetId: string, host: string) {
  return {
    id,
    targetId,
    pathPrefix: '/',
    exposure: 'public',
    tls: { owner: 'none' },
    domains: [host],
    listeners: [{ port: 80, tls: false }],
    upstream: 'http://127.0.0.1:3000',
  };
}

function buildLegacy0309Catalog() {
  const mixedSystemd = systemdTarget('api', 'mixed-api.service');
  const mixedPm2 = pm2Target('legacy-worker', 'mixed-legacy-worker');
  const purePm2 = pm2Target('bot', 'pure-pm2-bot');
  const staticSite = staticTarget('web');
  const containerSvc = dockerTarget('cache', 'example-cache');

  return {
    schema: 'host-apps-catalog/v1',
    revision: 12,
    deployments: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'pure-pm2-app',
          deploymentId: 'primary',
          environment: 'production',
        },
        releaseSha: SHA_OLD,
        runtimeRoot: '/srv/pure-pm2-app',
        targets: [purePm2],
        routes: [buildRoute('bot-web', 'bot', 'bot.example.test')],
        releases: [{ releaseSha: SHA_OLD, targets: [purePm2] }],
        ownedSystemdTargets: [],
        registeredAt: STAMP,
      },
      {
        identity: {
          schemaVersion: 1,
          projectId: 'mixed-app',
          deploymentId: 'primary',
          environment: 'production',
        },
        releaseSha: SHA_CURRENT,
        runtimeRoot: '/srv/mixed-app',
        targets: [mixedSystemd, mixedPm2],
        routes: [
          buildRoute('api-http', 'api', 'api.example.test'),
          buildRoute('worker-http', 'legacy-worker', 'worker.example.test'),
        ],
        releases: [
          { releaseSha: SHA_OLD, targets: [mixedPm2] },
          { releaseSha: SHA_CURRENT, targets: [mixedSystemd, mixedPm2] },
        ],
        ownedSystemdTargets: [{ id: 'api', unit: 'mixed-api.service' }],
        registeredAt: STAMP,
      },
      {
        identity: {
          schemaVersion: 1,
          projectId: 'static-and-docker',
          deploymentId: 'primary',
          environment: 'production',
        },
        releaseSha: SHA_CURRENT,
        runtimeRoot: '/srv/static-and-docker',
        targets: [staticSite, containerSvc],
        routes: [],
        releases: [{ releaseSha: SHA_CURRENT, targets: [staticSite, containerSvc] }],
        ownedSystemdTargets: [],
        registeredAt: STAMP,
      },
    ],
  };
}

function makeLinuxActivationSeams(input: {
  libraryRoot: string;
  version: string;
  verifyCandidate?: HostAppsInstallInput['verifyCandidate'];
}): Pick<
  HostAppsInstallInput,
  'activateSystemd' | 'systemd' | 'verifyResident' | 'verifyCandidate'
> {
  return {
    activateSystemd: true,
    systemd: {
      run: async () => {},
      capture: async (command) => ({
        exitCode: 0,
        stdout: command.args?.includes('--value')
          ? '4242\n'
          : 'ActiveState=active\nMainPID=4242\n',
        stderr: '',
      }),
      readExecutable: async () =>
        path.join(input.libraryRoot, input.version, 'stitchdevkit-node'),
    },
    verifyResident: async () => {},
    verifyCandidate:
      input.verifyCandidate ??
      (async ({ version }) => ({
        version,
        planeVersion: version,
        resident: 'ready',
        inventory: { outcome: 'ok', errors: 0 },
      })),
  };
}

describe('0.309.x to current catalog.json legacy PM2 pruning during apps-install', () => {
  test('prunes legacy PM2 targets/releases/deployments before real verifyCandidateCatalog, preserves systemd/docker/static, writes one-time backup, and stays idempotent', async () => {
    const targetRoot = await tempRoot.shortRoot('cm-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const version = await readCurrentVersion();
    await mkdir(paths.stateRoot, { recursive: true });
    const catalogFile = path.join(paths.stateRoot, 'catalog.json');
    const originalBody = `${JSON.stringify(buildLegacy0309Catalog(), null, 2)}\n`;
    await writeFile(catalogFile, originalBody);
    await chmod(catalogFile, 0o640);

    /* Strict catalog reader rejects the unmigrated 0.309.x catalog. */
    await expect(readHostAppsCatalog(catalogFile)).rejects.toThrow();

    /* Real compiled node-read-service --check-catalog runs because verifyCatalog is NOT stubbed. */
    await installHostApps({
      packageRoot,
      targetRoot,
      platform: 'linux',
      nodeId: 'catalog-upgrade-node',
      buildBinary,
      ...makeLinuxActivationSeams({ libraryRoot: paths.libraryRoot, version }),
    });

    const migrated = await readHostAppsCatalog(catalogFile);
    expect(migrated.revision).toBe(13);
    expect(migrated.deployments.map((d) => d.identity.projectId)).toEqual([
      'mixed-app',
      'static-and-docker',
    ]);
    const mixed = migrated.deployments.find((d) => d.identity.projectId === 'mixed-app');
    expect(mixed?.targets.map((target) => `${target.kind}:${target.id}`)).toEqual([
      'systemd:api',
    ]);
    expect(mixed?.routes.map((route) => route.id)).toEqual(['api-http']);
    expect(mixed?.releases).toHaveLength(1);
    expect(mixed?.releases[0]?.releaseSha).toBe(SHA_CURRENT);
    expect(
      mixed?.releases[0]?.targets.map((target) => `${target.kind}:${target.id}`),
    ).toEqual(['systemd:api']);

    const untouched = migrated.deployments.find(
      (d) => d.identity.projectId === 'static-and-docker',
    );
    expect(untouched?.targets.map((target) => `${target.kind}:${target.id}`)).toEqual([
      'static:web',
      'docker:cache',
    ]);

    const backupFile = `${catalogFile}.pre-pm2-removal`;
    expect(await readFile(backupFile, 'utf8')).toBe(originalBody);
    expect((await stat(backupFile)).mode & 0o777).toBe(0o600);
    expect((await stat(catalogFile)).mode & 0o777).toBe(0o640);

    /* Second install is idempotent: revision stays 13 and original backup stays untouched. */
    await installHostApps({
      packageRoot,
      targetRoot,
      platform: 'linux',
      nodeId: 'catalog-upgrade-node',
      buildBinary,
      ...makeLinuxActivationSeams({ libraryRoot: paths.libraryRoot, version }),
    });
    expect((await readHostAppsCatalog(catalogFile)).revision).toBe(13);
    expect(await readFile(backupFile, 'utf8')).toBe(originalBody);
  }, 180_000);

  test('restores original catalog.json byte-for-byte when a post-switch install step fails', async () => {
    const targetRoot = await tempRoot.shortRoot('cr-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const version = await readCurrentVersion();
    await mkdir(paths.stateRoot, { recursive: true });
    const catalogFile = path.join(paths.stateRoot, 'catalog.json');
    const originalBody = `${JSON.stringify(buildLegacy0309Catalog(), null, 2)}\n`;
    await writeFile(catalogFile, originalBody);
    await chmod(catalogFile, 0o640);

    let proofAttempted = false;
    await expect(
      installHostApps({
        packageRoot,
        targetRoot,
        platform: 'linux',
        nodeId: 'catalog-rollback-node',
        buildBinary,
        ...makeLinuxActivationSeams({
          libraryRoot: paths.libraryRoot,
          version,
          verifyCandidate: async () => {
            proofAttempted = true;
            throw new Error('induced-catalog-rollback-failure');
          },
        }),
      }),
    ).rejects.toThrow(/candidate|induced-catalog-rollback-failure/);

    expect(proofAttempted).toBe(true);
    expect(await readFile(catalogFile, 'utf8')).toBe(originalBody);
    expect((await stat(catalogFile)).mode & 0o777).toBe(0o640);
  }, 180_000);

  test('restores original catalog.json byte-for-byte when pre-switch verifyCatalog fails', async () => {
    const targetRoot = await tempRoot.shortRoot('cp-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const version = await readCurrentVersion();
    await mkdir(paths.stateRoot, { recursive: true });
    const catalogFile = path.join(paths.stateRoot, 'catalog.json');
    const originalBody = `${JSON.stringify(buildLegacy0309Catalog(), null, 2)}\n`;
    await writeFile(catalogFile, originalBody);
    await chmod(catalogFile, 0o640);

    let catalogChecked = false;
    await expect(
      installHostApps({
        packageRoot,
        targetRoot,
        platform: 'linux',
        nodeId: 'catalog-preswitch-rollback-node',
        buildBinary,
        ...makeLinuxActivationSeams({ libraryRoot: paths.libraryRoot, version }),
        verifyCatalog: async () => {
          catalogChecked = true;
          expect((await readHostAppsCatalog(catalogFile)).revision).toBe(13);
          throw new Error('induced-pre-switch-catalog-check-failure');
        },
      }),
    ).rejects.toThrow('induced-pre-switch-catalog-check-failure');

    expect(catalogChecked).toBe(true);
    expect(await readFile(catalogFile, 'utf8')).toBe(originalBody);
    expect((await stat(catalogFile)).mode & 0o777).toBe(0o640);
  }, 180_000);

  test('negative controls: corrupt JSON, unknown target kind, malformed PM2 target, corrupt deployment field, and symlink backup fail closed', async () => {
    const base = buildLegacy0309Catalog();
    const version = await readCurrentVersion();
    const invalidCatalogs: Array<{ label: string; body: string }> = [
      { label: 'corrupt JSON', body: '{not-valid-json' },
      {
        label: 'unknown non-pm2 target kind',
        body: JSON.stringify({
          ...base,
          deployments: [
            {
              ...base.deployments[0],
              targets: [
                {
                  id: 'mystery',
                  kind: 'bogus',
                  lifecycle: 'continuous',
                  criticality: 'critical',
                  probes: [],
                  resourceBudget: { memoryMb: 128, cpuPercent: 50 },
                },
              ],
              routes: [],
              releases: [],
            },
          ],
        }),
      },
      {
        label: 'malformed pm2 target with unexpected extra field',
        body: JSON.stringify({
          ...base,
          deployments: [
            {
              ...base.deployments[0],
              targets: [{ ...pm2Target('bot', 'pure-pm2-bot'), extraBad: true }],
              routes: [],
              releases: [],
            },
          ],
        }),
      },
      {
        label: 'pure-pm2 deployment carrying corrupt deployment-level field',
        body: JSON.stringify({
          ...base,
          deployments: [{ ...base.deployments[0], corruptDeploymentField: true }],
        }),
      },
      {
        label: 'corrupt route referencing a pruned pm2 target',
        body: JSON.stringify({
          ...base,
          deployments: [
            {
              ...base.deployments[0],
              routes: [{ targetId: 'bot', garbage: true }],
            },
          ],
        }),
      },
    ];

    for (const entry of invalidCatalogs) {
      const targetRoot = await tempRoot.shortRoot('cn-');
      const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
      await mkdir(paths.stateRoot, { recursive: true });
      const catalogFile = path.join(paths.stateRoot, 'catalog.json');
      await writeFile(catalogFile, `${entry.body}\n`);

      await expect(
        installHostApps({
          packageRoot,
          targetRoot,
          platform: 'linux',
          nodeId: 'catalog-negative-node',
          buildBinary,
          ...makeLinuxActivationSeams({ libraryRoot: paths.libraryRoot, version }),
        }),
      ).rejects.toThrow('installed-reader-catalog-incompatible');
      expect(await Bun.file(`${catalogFile}.pre-pm2-removal`).exists()).toBe(false);
      expect(await readFile(catalogFile, 'utf8')).toBe(`${entry.body}\n`);
    }

    /* A symlink planted at the backup path refuses fail-closed without overwriting the link target. */
    const symRoot = await tempRoot.shortRoot('cs-');
    const symPaths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: symRoot });
    await mkdir(symPaths.stateRoot, { recursive: true });
    const symCatalog = path.join(symPaths.stateRoot, 'catalog.json');
    const victim = path.join(symRoot, 'victim.txt');
    const originalBody = `${JSON.stringify(base, null, 2)}\n`;
    await writeFile(symCatalog, originalBody);
    await writeFile(victim, 'untouched\n');
    await symlink(victim, `${symCatalog}.pre-pm2-removal`);

    await expect(
      installHostApps({
        packageRoot,
        targetRoot: symRoot,
        platform: 'linux',
        nodeId: 'catalog-symlink-node',
        buildBinary,
        ...makeLinuxActivationSeams({ libraryRoot: symPaths.libraryRoot, version }),
      }),
    ).rejects.toThrow('host-apps-catalog-backup-unwritable');
    expect(await readFile(victim, 'utf8')).toBe('untouched\n');
    expect(await readFile(symCatalog, 'utf8')).toBe(originalBody);
  }, 180_000);
});
