import { expect } from 'bun:test';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/index.ts';
import { loadDevStandDeclaration } from '../src/dev-stand/discover.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { parkDevStand, wakeDevStand } from '../src/node/dev-stands/park-wake.ts';
import { pinDevStand, unpinDevStand } from '../src/node/dev-stands/policy-store.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';

/*
 * Native proof of the single DEV stand model on the host's real systemd:
 * the stand declares its roles ONLY in `devkit.dev.ts`, `dev-stands.json` omits `roles`,
 * and `readNodeDevStands`, `pinDevStand`, `parkDevStand`, and `wakeDevStand` derive and drive
 * the real installed systemd units by matching `[X-StitchDevKit-DevStand]` `Id` and `Root`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

async function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('ephemeral-port-unavailable')));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

nativeTest(
  'a stand declared only in devkit.dev.ts and listed in dev-stands.json without roles pins, parks, and wakes on real systemd',
  async () => {
    const root = await roots.shortRoot('devkit-probe-151-');
    await chmod(root, 0o755);
    const repoRoot = path.join(root, 'repo');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const policyDir = path.join(root, 'policy');
    await Promise.all(
      [
        path.join(repoRoot, 'src'),
        path.join(repoRoot, 'dist'),
        etcDir,
        stateRoot,
        policyDir,
      ].map((dir) => mkdir(dir, { recursive: true })),
    );
    await chmod(repoRoot, 0o755);
    await chmod(path.join(repoRoot, 'src'), 0o755);
    await chmod(path.join(repoRoot, 'dist'), 0o755);

    const standId = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const slice = `${standId}.slice`;
    const unitName = `${standId}-web-dev.service`;
    const port = await reserveEphemeralPort();
    const contractImport = path.join(import.meta.dir, '../src/dev-stand/contract.ts');

    await writeFileExactMode(
      path.join(repoRoot, 'package.json'),
      `${JSON.stringify({ name: standId, private: true, type: 'module' }, null, 2)}\n`,
      { mode: 0o644 },
    );
    await writeFileExactMode(path.join(repoRoot, 'bun.lock'), '{}\n', { mode: 0o644 });
    await writeFileExactMode(
      path.join(repoRoot, 'src/server.js'),
      [
        'const server = Bun.serve({',
        `  hostname: '127.0.0.1', port: ${port},`,
        "  fetch() { return new Response('native-stand-ok', { status: 200 }); },",
        '});',
        'const stop = () => { server.stop(true); process.exit(0); };',
        "process.on('SIGTERM', stop);",
        "process.on('SIGINT', stop);",
      ].join('\n'),
      { mode: 0o644 },
    );
    await writeFileExactMode(
      path.join(repoRoot, 'dist/cache.bin'),
      'recoverable-artifact-bytes\n',
      { mode: 0o644 },
    );
    await writeFileExactMode(
      path.join(repoRoot, 'devkit.dev.ts'),
      [
        `import { defineDevStand } from ${JSON.stringify(contractImport)};`,
        'export default defineDevStand({',
        `  id: ${JSON.stringify(standId)},`,
        `  slice: ${JSON.stringify(slice)},`,
        '  roles: [',
        '    {',
        "      id: 'web',",
        "      command: { executable: 'bun', args: ['src/server.js'] },",
        `      readiness: { kind: 'http', url: 'http://127.0.0.1:${port}/', timeoutMs: 15_000 },`,
        "      memoryPause: { mode: 'pausable', reason: 'native dev-stands probe' },",
        '    },',
        '  ],',
        '});',
      ].join('\n'),
      { mode: 0o644 },
    );
    await requireProcess(['git', 'init', '-b', 'main'], repoRoot);

    const loaded = await loadDevStandDeclaration({
      cwd: repoRoot,
      bunPath: await realpath(process.execPath),
      skipDevkitCheck: true,
    });
    const driver = createDefaultDevStandHostDriver({
      systemdUnitDir: '/etc/systemd/system',
      policyDir,
      stateRoot,
    });

    const profileFile = path.join(etcDir, 'apps-profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'native-dev-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    // Notice: NO `roles` field in dev-stands.json — roles come solely from devkit-dev units.
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      `${JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
        stands: [
          {
            id: standId,
            projectId: standId,
            projectRoot: repoRoot,
            permanent: false,
            recoverablePaths: ['dist'],
            wake: {
              lockfile: 'bun.lock',
              install: [process.execPath, '-e', 'process.exit(0)'],
              requiredDiskBytes: 1_024,
              requiredMemoryBytes: 1_024,
              readinessUrls: [`http://127.0.0.1:${port}/`],
              probeTimeoutMs: 15_000,
              probeIntervalMs: 100,
            },
          },
        ],
      })}\n`,
    );

    const cleanupUnits = [unitName, slice];
    await adoptProbeUnits(cleanupUnits);
    try {
      await upDevStand({
        declaration: loaded.declaration,
        repoRoot,
        driver,
        bunPath: await realpath(process.execPath),
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        syncMemoryPolicy: false,
      });

      // 1) Read derives the devkit-dev unit role and reports running/hot.
      const before = await readNodeDevStands({ profileFile });
      expect(before.stands).toHaveLength(1);
      expect(before.stands[0]?.state).toBe('hot');
      expect(before.stands[0]?.roles).toEqual([
        {
          id: 'web',
          kind: 'systemd',
          status: 'running',
          pid: expect.any(Number),
          unit: unitName,
          processName: null,
        },
      ]);
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);

      // 2) Pin protects the stand from park; unpin allows park.
      const pinUntil = new Date(Date.now() + 600_000).toISOString();
      const pinned = await pinDevStand({
        standId,
        until: pinUntil,
        reason: 'native pin check',
        setBy: 'native-test',
        profileFile,
      });
      expect(pinned.status).toBe('pinned');
      await expect(parkDevStand({ standId, profileFile })).rejects.toMatchObject({
        code: 'stand-pinned',
      });
      expect(await unitProperty(unitName, 'ActiveState')).toBe('active');
      expect(await Bun.file(path.join(repoRoot, 'dist/cache.bin')).exists()).toBe(true);

      const unpinned = await unpinDevStand({ standId, profileFile });
      expect(unpinned.status).toBe('unpinned');

      // 3) Park stops the real systemd unit, clears dist/, and records cold.
      const parked = await parkDevStand({ standId, profileFile });
      expect(parked.state).toBe('cold');
      expect(await unitProperty(unitName, 'ActiveState')).toBe('inactive');
      expect(await Bun.file(path.join(repoRoot, 'dist/cache.bin')).exists()).toBe(false);

      const whileCold = await readNodeDevStands({ profileFile });
      expect(whileCold.stands[0]?.state).toBe('cold');
      expect(whileCold.stands[0]?.roles[0]?.status).toBe('stopped');

      // 4) Wake starts the real systemd unit again and confirms readiness URL.
      const woken = await wakeDevStand({ standId, profileFile });
      expect(woken.state).toBe('hot');
      expect(woken.wake.verifiedUrls).toEqual([`http://127.0.0.1:${port}/`]);
      expect(await unitProperty(unitName, 'ActiveState')).toBe('active');
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('native-stand-ok');
    } finally {
      await removeDevStand({
        declaration: loaded.declaration,
        repoRoot,
        driver,
        syncMemoryPolicy: false,
      }).catch(() => undefined);
      await removeProbeUnits(cleanupUnits);
    }
  },
  120_000,
);
