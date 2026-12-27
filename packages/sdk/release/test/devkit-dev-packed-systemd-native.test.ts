import { afterAll, expect } from 'bun:test';
import { chmod, mkdir, readFile, realpath, symlink, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  type PackageRegistry,
  startPackageRegistry,
} from '../../../../test/fixtures/package-registry.ts';
import {
  consumerBin,
  consumerEnvironment,
  installConsumer,
  packedDevkit,
  parseJsonOutput,
} from '../../../../test/fixtures/packed-consumer.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { sliceCgroupPath } from '../src/run/envelope.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';

/*
 * Native acceptance proof for mutating `devkit dev` commands (`apply`, `up`, `restart`, `down`,
 * `remove`) executed strictly as child processes from the packed `stitchdevkit` package
 * (`node_modules/.bin/devkit dev`) against the host's real systemd manager, with node policy
 * (`settings.json`) and state isolated under a temporary `DEVKIT_NODE_ROOT`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);
const COMMAND_TIMEOUT_MS = 120_000;

let registry: PackageRegistry | undefined;

afterAll(() => registry?.close());

const ApplyOutputSchema = z
  .object({
    id: z.string(),
    slice: z
      .object({ unit: z.string(), action: z.enum(['created', 'preserved']) })
      .loose(),
    units: z.array(
      z.object({ roleId: z.string(), unit: z.string(), action: z.string() }).loose(),
    ),
  })
  .loose();

const HealthPayloadSchema = z.strictObject({
  ok: z.literal(true),
  pid: z.number().int().positive(),
});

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

async function activeParents(slice: string): Promise<string[]> {
  const active: string[] = [];
  for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1)) {
    if ((await unitProperty(parent, 'ActiveState')) === 'active') active.push(parent);
  }
  return active;
}

async function fetchHealth(port: number): Promise<z.infer<typeof HealthPayloadSchema>> {
  const response = await fetch(`http://127.0.0.1:${port}/health`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(response.status).toBe(200);
  return HealthPayloadSchema.parse(await response.json());
}

async function expectPortRefused(port: number): Promise<void> {
  let reachable = false;
  try {
    await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    reachable = true;
  } catch {
    // Expected: stopped systemd unit closed the listener.
  }
  expect(reachable).toBe(false);
}

nativeTest(
  'packed node_modules/.bin/devkit dev runs apply, up, restart, down and remove against real systemd',
  async () => {
    const archiveRoot = await realpath(await roots('devkit-dev-packed-archives-'));
    const archive = await packedDevkit(archiveRoot);
    registry = await startPackageRegistry({ archives: [archive] });

    const repo = await roots.shortRoot('devkit-probe-packed-dev-');
    await chmod(repo, 0o755);

    const standId = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const slice = `${standId}.slice`;
    const unitName = `${standId}-api-dev.service`;
    const port = await reserveEphemeralPort();
    const bunPath = await realpath(process.execPath);

    await installConsumer({
      directory: repo,
      registry,
      installRoots: ['.'],
      files: {
        'package.json': `${JSON.stringify(
          {
            name: standId,
            private: true,
            type: 'module',
            devDependencies: { stitchdevkit: archive.version },
          },
          null,
          2,
        )}\n`,
        'src/server.js': [
          'const server = Bun.serve({',
          `  hostname: '127.0.0.1', port: ${port},`,
          '  fetch(request) {',
          '    const url = new URL(request.url);',
          "    if (url.pathname === '/health') {",
          '      return Response.json({ ok: true, pid: process.pid });',
          '    }',
          "    return new Response('not found', { status: 404 });",
          '  },',
          '});',
          'const stop = () => { server.stop(true); process.exit(0); };',
          "process.on('SIGTERM', stop);",
          "process.on('SIGINT', stop);",
          '',
        ].join('\n'),
        'devkit.dev.ts': [
          "import { defineDevStand } from 'stitchdevkit/release/dev-stand';",
          'export default defineDevStand({',
          `  id: ${JSON.stringify(standId)},`,
          `  slice: ${JSON.stringify(slice)},`,
          '  roles: [',
          '    {',
          "      id: 'api',",
          "      command: { executable: 'bun', args: ['src/server.js'] },",
          `      readiness: { kind: 'http', url: 'http://127.0.0.1:${port}/health', timeoutMs: 15_000 },`,
          "      memoryPause: { mode: 'pausable', reason: 'packed dev-stand native probe' },",
          '    },',
          '  ],',
          '});',
          '',
        ].join('\n'),
      },
    });
    await chmod(path.join(repo, 'src'), 0o755);
    await writeFileExactMode(
      path.join(repo, 'src/server.js'),
      await readFile(path.join(repo, 'src/server.js'), 'utf8'),
      { mode: 0o644 },
    );

    const nodeRoot = await realpath(await roots.shortRoot('devkit-probe-packed-node-'));
    await chmod(nodeRoot, 0o755);
    const homeDir = await realpath(await roots('devkit-dev-packed-home-'));
    await mkdir(path.join(nodeRoot, 'etc/stitchdevkit'), { recursive: true });
    await mkdir(path.join(nodeRoot, 'etc/systemd'), { recursive: true });
    await mkdir(path.join(nodeRoot, 'var/lib/stitchdevkit/apps'), { recursive: true });
    const systemdLink = path.join(nodeRoot, 'etc/systemd/system');
    await symlink('/etc/systemd/system', systemdLink);

    const environment = await consumerEnvironment({
      home: homeDir,
      nodeRoot,
    });

    const devkit = consumerBin(repo, 'devkit');
    const identityFlags = [
      '--user',
      PROBE_ACCOUNT.user,
      '--group',
      PROBE_ACCOUNT.group,
      '--bun-path',
      bunPath,
    ];
    const runDev = (args: readonly string[]) =>
      runProcess([devkit, 'dev', ...args], repo, {
        environment,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });

    const probeUnits = [unitName, slice];
    const parentsBefore = await activeParents(slice);
    await adoptProbeUnits(probeUnits);
    try {
      /* 1. apply reconciles real systemd units and isolated settings. */
      const applied = await runDev(['apply', '--json', ...identityFlags]);
      expect(
        applied.exitCode,
        `devkit dev apply failed:\n${applied.stderr}\n${applied.stdout}`,
      ).toBe(0);
      const appliedJson = ApplyOutputSchema.parse(
        parseJsonOutput(['devkit', 'dev', 'apply'], applied.stdout),
      );
      expect(appliedJson.id).toBe(standId);
      expect(appliedJson.slice.unit).toBe(slice);
      expect(appliedJson.units).toContainEqual(
        expect.objectContaining({ roleId: 'api', unit: unitName, action: 'created' }),
      );
      expect(await Bun.file(path.join('/etc/systemd/system', unitName)).exists()).toBe(
        true,
      );
      expect(
        await readFile(
          path.join(nodeRoot, 'etc/stitchdevkit', NODE_SETTINGS_FILE),
          'utf8',
        ),
      ).toContain(unitName);

      /* 2. up starts the real systemd unit and proves live HTTP readiness. */
      const started = await runDev(['up', '--json', ...identityFlags]);
      expect(
        started.exitCode,
        `devkit dev up failed:\n${started.stderr}\n${started.stdout}`,
      ).toBe(0);
      expect(await unitProperty(unitName, 'ActiveState')).toBe('active');
      expect(await unitProperty(unitName, 'SubState')).toBe('running');
      expect(await unitProperty(unitName, 'User')).toBe(PROBE_ACCOUNT.user);
      expect(await unitProperty(unitName, 'Slice')).toBe(slice);
      const pidBefore = Number(await unitProperty(unitName, 'MainPID'));
      expect(pidBefore).toBeGreaterThan(0);
      const healthBefore = await fetchHealth(port);
      expect(healthBefore).toEqual({ ok: true, pid: pidBefore });

      /* 3. restart stops and restarts the real systemd unit with a new MainPID. */
      const restarted = await runDev(['restart', '--json', ...identityFlags]);
      expect(
        restarted.exitCode,
        `devkit dev restart failed:\n${restarted.stderr}\n${restarted.stdout}`,
      ).toBe(0);
      expect(await unitProperty(unitName, 'ActiveState')).toBe('active');
      expect(await unitProperty(unitName, 'SubState')).toBe('running');
      const pidAfter = Number(await unitProperty(unitName, 'MainPID'));
      expect(pidAfter).toBeGreaterThan(0);
      expect(pidAfter).not.toBe(pidBefore);
      const healthAfter = await fetchHealth(port);
      expect(healthAfter).toEqual({ ok: true, pid: pidAfter });

      /* 4. down stops the real systemd unit and closes its listener. */
      const stopped = await runDev(['down', '--json']);
      expect(
        stopped.exitCode,
        `devkit dev down failed:\n${stopped.stderr}\n${stopped.stdout}`,
      ).toBe(0);
      expect(await unitProperty(unitName, 'ActiveState')).toBe('inactive');
      await expectPortRefused(port);
    } finally {
      await runDev(['remove', '--json']).catch(() => undefined);
      await removeProbeUnits(probeUnits);
      for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1).reverse()) {
        if (parentsBefore.includes(parent)) continue;
        if ((await unitProperty(parent, 'SliceOf')) === '') {
          await runProcess(['systemctl', 'stop', '--', parent], '/');
        }
      }
      await unlink(systemdLink).catch(() => undefined);
    }

    expect(await Bun.file(path.join('/etc/systemd/system', unitName)).exists()).toBe(
      false,
    );
    expect(await Bun.file(path.join('/etc/systemd/system', slice)).exists()).toBe(false);
    const listed = await runProcess(
      ['systemctl', 'list-units', '--all', `${standId}*`, '--no-legend'],
      '/',
    );
    expect(listed.stdout.trim()).toBe('');
  },
  240_000,
);
