import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, writeFileExactMode } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { hostAppsAdapters, readHostAppsProfile } from '../src/host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../src/host-apps/runtime.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

/** One deployment, supervised by PM2, declared exactly as a node would declare it. */
function pm2DeploymentManifest() {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'legacy-shop',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha: 'a'.repeat(40),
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
        processName: 'legacy-shop-api',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['ready'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      },
    ],
    routes: [],
  });
}

/* Installed nodes keep service and supervisor sockets under these roots: each must fit 103 bytes. */
const tempRoot = temporaryRoots();

const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('installed adapters reach the machine', () => {
  /*
   * The profile has carried `adapters` since per-deployment adapters landed and the
   * installed operator has composed them since then — but the installer never
   * wrote the field, so a Linux node got `systemd` alone and every PM2
   * deployment on the machine stayed `unsupported-contract`. The mechanism existed
   * and nothing called it.
   */
  test('writes the declared adapters into the profile on disk', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
      adapters: ['systemd', 'pm2'],
    });

    const onDisk = await readHostAppsProfile({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    });
    expect(receipt.profile.adapters).toEqual(['systemd', 'pm2']);
    expect(hostAppsAdapters(onDisk)).toEqual(['systemd', 'pm2']);
    /*
     * This installs, which means it compiles every node command as a standalone
     * binary. The default budget is five seconds, which is not a statement about
     * compilation at all — the test was red on a loaded machine and green on the
     * next run, which teaches re-running rather than reading. The budget its
     * sibling states is the honest one for the same work.
     */
  }, 120_000);

  test('keeps a node that declared none exactly as it was', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
    });

    const onDisk = await readHostAppsProfile({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
    });
    expect(onDisk.adapters).toBeUndefined();
    expect(hostAppsAdapters(onDisk)).toEqual(['systemd']);
    /*
     * This installs, so it compiles every node command as a standalone binary.
     * The default five seconds is not a statement about compilation: it held
     * only while the shared binary cache happened to be warm, and the first
     * source edit that invalidated the cache turned it red — with a `chmod`
     * ENOENT on a staging directory the timeout had killed halfway through,
     * which names nothing about the cause. The budget its sibling states is the
     * honest one for the same work.
     */
  }, 120_000);

  /**
   * The timer belongs to the platform, not to how the node supervises what it
   * runs. Gated on `systemd` at first, and the fleet said so at once:
   * two of three nodes run the transitional PM2 profile on real systemd, so two
   * of three would never have noticed a release — the drift the timer exists to
   * remove, reintroduced by the condition meant to install it.
   */
  test('a node on the transitional profile still gets the thing that notices a release', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');

    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      profileMode: 'pm2',
      nodeId: 'node-gamma',
    });

    expect(receipt.profile.mode).toBe('pm2');
    /* Its deployments are not systemd's, so the reconcile unit stays away. */
    expect(receipt.bootUnit).toBe(null);
    expect(
      await Bun.file(
        path.join(targetRoot, 'etc/systemd/system/stitchdevkit-apps-reconcile.service'),
      ).exists(),
    ).toBe(false);
    /* Its surface is still this machine's, so the timer belongs here. */
    expect(receipt.updateTimer).toBe(
      path.join(targetRoot, 'etc/systemd/system/stitchdevkit-apps-update.timer'),
    );
    expect(
      await readlink(
        path.join(
          targetRoot,
          'etc/systemd/system/timers.target.wants/stitchdevkit-apps-update.timer',
        ),
      ),
    ).toBe('../stitchdevkit-apps-update.timer');
  }, 120_000);

  test('accepts the declaration through the installer command line', async () => {
    const root = await tempRoot.shortRoot('rc-');
    const declaration = path.join(root, 'runtime-owner.json');
    await writeFile(
      declaration,
      `${JSON.stringify({
        nodeConfigFile: '/Users/example-user/.config/stitchwire/node.json',
        callers: [
          {
            caller: 'base-dev',
            scopes: ['runtime-read', 'runtime-control'],
            targets: ['media-stack'],
          },
        ],
      })}\n`,
    );
    let received: Parameters<typeof installHostApps>[0] | null = null;

    await runHostAppsInstallCli({
      args: [
        '--node-id',
        'node-gamma',
        '--adapters',
        'systemd,pm2',
        '--runtime-owner-declaration',
        declaration,
      ],
      uid: 0,
      platform: 'linux',
      install: async (options) => {
        received = options;
        throw new Error('stop after arguments');
      },
      write: () => undefined,
    }).catch(() => undefined);

    expect(received).toMatchObject({
      adapters: ['systemd', 'pm2'],
      runtimeOwnerService: {
        nodeConfigFile: '/Users/example-user/.config/stitchwire/node.json',
        callers: [
          {
            caller: 'base-dev',
            scopes: ['runtime-read', 'runtime-control'],
            targets: ['media-stack'],
          },
        ],
      },
    });
  });
});

/**
 * The chain the previous half stopped one step short of.
 *
 * Composing adapters was proven; what the composition was written for — an
 * installed operator reporting a real PM2 state — was proven only by handing
 * the operator an observer the test had made itself, which is exactly the shape
 * of evidence that lets a broken machine pass.
 *
 * PM2 itself is not ours to test, so the seam is its protocol: a real
 * subprocess, invoked by the real operator through the profile written by the
 * real installer, answering `jlist` in PM2's own JSON. Everything on our side
 * of that line is the shipped code.
 */
describe('installation to snapshot, without a hand-made observer', () => {
  async function fakePm2(root: string): Promise<{ command: string; log: string }> {
    const command = path.join(root, 'pm2');
    const log = path.join(root, 'pm2-invocations');
    await writeFileExactMode(
      command,
      [
        '#!/usr/bin/bash',
        `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
        'if [ "$1" = "jlist" ]; then',
        '  printf \'%s\' \'[{"name":"legacy-shop-api","pid":4242,"pm_id":0,"monit":{},"pm2_env":{"status":"online","restart_time":3,"pm_uptime":1}}]\'',
        '  exit 0',
        'fi',
        'exit 1',
      ].join('\n'),
      { mode: 0o755 },
    );
    return { command, log };
  }

  test('an installed operator reports the PM2 state PM2 reported', async () => {
    const targetRoot = await tempRoot.shortRoot('ha-');
    const supervisorRoot = await tempRoot.shortRoot('pm-');
    const pm2 = await fakePm2(supervisorRoot);

    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-gamma',
      adapters: ['systemd', 'pm2'],
      pm2Command: pm2.command,
    });

    /*
     * Installation sees PM2 and does not touch it. Not read from the source —
     * read from PM2 itself, which has recorded nothing at all.
     */
    expect(await Bun.file(pm2.log).exists()).toBeFalse();

    const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    const runtimeRoot = path.join(targetRoot, 'srv/legacy-shop');
    const sealed = pm2DeploymentManifest();
    await mkdir(path.join(runtimeRoot, 'releases', sealed.releaseSha, '.release'), {
      recursive: true,
    });
    await writeFile(
      path.join(
        runtimeRoot,
        'releases',
        sealed.releaseSha,
        '.release/runtime-manifest.json',
      ),
      JSON.stringify(sealed),
    );
    await mkdir(path.join(runtimeRoot, 'state/runtime/manifests'), { recursive: true });
    await writeFile(
      path.join(runtimeRoot, 'state/runtime/manifests/active.json'),
      JSON.stringify({
        schema: 'active-runtime-manifest-set/v1',
        manifests: [
          {
            identity: sealed.identity,
            releaseSha: sealed.releaseSha,
            manifestSha256: createHash('sha256')
              .update(canonicalJson(sealed))
              .digest('hex'),
            activatedAt: '2026-08-24T05:00:00.000Z',
          },
        ],
        transitions: [],
      }),
    );
    await registerHostAppsDeployment({
      catalogFile: path.join(stateRoot, 'catalog.json'),
      runtimeRoot,
      manifest: sealed,
      registeredAt: '2026-08-24T05:00:00.000Z',
    });

    const operator = await createInstalledHostAppsOperator({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json'),
      targetRoot,
    });
    const snapshot = await operator.snapshot();

    const row = snapshot.rows.find((entry) => entry.identity.targetId === 'api');
    expect(row).toMatchObject({ state: 'running', pid: 4242, restarts: 3 });
    /* And the only thing ever asked of PM2 was a question. */
    const asked = (await readFile(pm2.log, 'utf8')).trim().split('\n');
    expect(asked).toEqual(['jlist']);
  }, 300_000);
});
