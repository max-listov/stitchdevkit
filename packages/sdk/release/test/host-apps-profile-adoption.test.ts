import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../src/host-apps/runtime.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

function manifest() {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'catalog-adoption-fixture',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: 'b'.repeat(40),
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        id: 'api',
        kind: 'pm2',
        processName: 'catalog-adoption-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      },
    ],
    routes: [],
  });
}

async function nodeFixture(): Promise<{
  targetRoot: string;
  stateRoot: string;
  profileFile: string;
  pm2Log: string;
  originProfile: string;
}> {
  const targetRoot = await tempRoot('devkit-profile-adoption-');
  const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
  const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
  const pm2Command = path.join(targetRoot, 'opt/pm2');
  const pm2Log = path.join(targetRoot, 'var/log/pm2-commands');
  await mkdir(path.dirname(profileFile), { recursive: true });
  await mkdir(path.dirname(pm2Command), { recursive: true });
  await mkdir(path.dirname(pm2Log), { recursive: true });
  await writeFile(
    pm2Command,
    [
      '#!/usr/bin/bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(pm2Log)}`,
      'if [ "$1" = "jlist" ]; then',
      '  printf \'%s\' \'[{"name":"catalog-adoption-api","pid":4242,"pm_id":0,"monit":{},"pm2_env":{"status":"online","restart_time":3,"pm_uptime":1}}]\'',
      '  exit 0',
      'fi',
      'exit 1',
    ].join('\n'),
  );
  await chmod(pm2Command, 0o755);
  await writeFile(
    profileFile,
    `${JSON.stringify(
      {
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'node-adoption',
        environment: 'production',
        stateRoot,
        pm2Command,
        portQuarantineMs: 90_000,
        retainedNodeSurfaces: 4,
        sockets: { 'project-metrics': '/run/metrics/project-metrics.sock' },
        routes: {
          includeRoot: '/etc/nginx/stitchdevkit.d',
          exposureAddresses: { localhost: '127.0.0.1' },
          credentialRoots: ['/etc/letsencrypt/live'],
        },
        releaseLifecycleTopic: 'releases.lifecycle',
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: '/run/stitchwire/agent.sock',
          timeoutMs: 1_000,
        },
      },
      null,
      2,
    )}\n`,
  );
  await mkdir(stateRoot, { recursive: true });
  const deployed = manifest();
  const runtimeRoot = path.join(targetRoot, 'srv/catalog-adoption');
  await mkdir(path.join(runtimeRoot, 'releases', deployed.releaseSha, '.release'), {
    recursive: true,
  });
  await writeFile(
    path.join(
      runtimeRoot,
      'releases',
      deployed.releaseSha,
      '.release/runtime-manifest.json',
    ),
    JSON.stringify(deployed),
  );
  await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: deployed.identity,
          releaseSha: deployed.releaseSha,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(deployed))
            .digest('hex'),
          activatedAt: '2026-08-28T00:00:00.000Z',
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile: path.join(stateRoot, 'catalog.json'),
    runtimeRoot,
    manifest: deployed,
    registeredAt: '2026-08-28T00:00:00.000Z',
  });
  const publicKeyPath = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
  const originProfile = path.join(targetRoot, 'etc/stitchdevkit/origin-profile.json');
  await writeFile(publicKeyPath, 'fixture public key');
  await writeFile(
    originProfile,
    `${JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: path.join(targetRoot, 'srv/stitchdevkit-origin'),
      publicKeyPath,
    })}\n`,
  );
  return { targetRoot, stateRoot, profileFile, pm2Log, originProfile };
}

describe('catalog profile adoption', () => {
  test('doctor input is degraded while a transitional profile bypasses a populated catalog', async () => {
    const node = await nodeFixture();
    const operator = await createInstalledHostAppsOperator({
      profileFile: node.profileFile,
      targetRoot: node.targetRoot,
    });

    const snapshot = await operator.snapshot();

    expect(snapshot.outcome).toBe('degraded');
    expect(snapshot.catalogRevision).toBe(0);
    expect(snapshot.errors).toContainEqual({
      deployment: 'node-adoption',
      outcome: 'catalog-bypassed',
    });
  });

  test('a Linux surface upgrade adopts canonical catalog authority without touching PM2', async () => {
    const node = await nodeFixture();
    const originBefore = await readFile(node.originProfile, 'utf8');

    const receipt = await installHostApps({
      packageRoot,
      targetRoot: node.targetRoot,
      buildBinary,
    });

    expect(receipt.profile).toMatchObject({
      mode: 'systemd',
      adapters: ['systemd', 'pm2'],
      nodeId: 'node-adoption',
      environment: 'production',
      portQuarantineMs: 90_000,
      retainedNodeSurfaces: 4,
      sockets: { 'project-metrics': '/run/metrics/project-metrics.sock' },
      releaseLifecycleTopic: 'releases.lifecycle',
    });
    expect(receipt.capabilities.capabilities).toContain('systemd');
    expect(receipt.capabilities.capabilities).toContain('pm2');
    expect(await readFile(node.originProfile, 'utf8')).toBe(originBefore);
    expect(await Bun.file(node.pm2Log).exists()).toBeFalse();

    const installed = await readHostAppsProfile({ profileFile: node.profileFile });
    const operator = await createInstalledHostAppsOperator({
      profileFile: node.profileFile,
      targetRoot: node.targetRoot,
    });
    const snapshot = await operator.snapshot();
    expect(installed.mode).toBe('systemd');
    expect(snapshot.outcome).toBe('ok');
    expect(snapshot.catalogRevision).toBe(1);
    expect(snapshot.rows.map((row) => row.selector)).toEqual([
      'catalog-adoption-fixture/primary/production/api',
    ]);
    expect(snapshot.rows[0]).toMatchObject({ state: 'running', pid: 4242 });
    expect((await readFile(node.pm2Log, 'utf8')).trim().split('\n')).toEqual(['jlist']);
    expect(canonicalJson(installed.routes)).toBe(canonicalJson(receipt.profile.routes));
  }, 120_000);

  test('an explicit transitional bootstrap request is not silently changed', async () => {
    const node = await nodeFixture();

    const receipt = await installHostApps({
      packageRoot,
      targetRoot: node.targetRoot,
      profileMode: 'pm2',
      buildBinary,
    });

    expect(receipt.profile.mode).toBe('pm2');
  }, 120_000);
});
