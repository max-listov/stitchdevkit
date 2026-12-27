import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { bunApi, bunWorker, defineApp } from '../src/app/define-app.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import { type DevStandRunnerRefusal, defineDevStand } from '../src/dev-stand/contract.ts';
import { devStandFromApp } from '../src/dev-stand/from-app.ts';
import type { DevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { parseDevStandOwnership } from '../src/dev-stand/ownership-section.ts';
import { applyDevStand, explainDevStand } from '../src/dev-stand/reconcile.ts';
import { discoverManagedSystemdDevStands } from '../src/host-apps/dev-stand-discovery.ts';
import { discoverManagedLaunchdDevStands } from '../src/host-apps/launchd-dev-stand-discovery.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { LAUNCHCTL_NO_SUCH_SERVICE } from '../src/supervisor/launchd-managed-agent.ts';
import { parseLaunchdDevStandOwnership } from '../src/supervisor/launchd-managed-ownership.ts';
import { devStandLaunchdPlistFilename } from '../src/supervisor/launchd-managed-plist.ts';
import { fixtureLaunchdLauncher } from './fixtures/direct-launchd-plist.ts';

const roots = temporaryRoots();
const encoder = new TextEncoder();

function okOutcome(stdout = ''): CommandOutcome {
  return {
    exitCode: 0,
    signal: null,
    descendantsStopped: false,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(''),
  };
}

function createFakeDriver(input: {
  root: string;
  platform: 'linux' | 'darwin';
  bunBin: string;
  systemctlCalls: string[][];
  launchctlCalls: string[][];
  loadedLabels?: Set<string>;
}): DevStandHostDriver {
  const { root, platform, bunBin, systemctlCalls, launchctlCalls } = input;
  const loadedLabels = input.loadedLabels ?? new Set<string>();
  const homeDir = path.join(root, 'home');
  const unitDir = path.join(root, 'units');
  const agentsDir = path.join(homeDir, 'Library/LaunchAgents');
  const logRoot = path.join(
    homeDir,
    'Library/Application Support/StitchDevKit/apps/logs',
  );
  const policyDir = path.join(root, 'etc');
  const stateRoot = path.join(root, 'state');
  return {
    platform,
    homeDir,
    systemdUnitDir: unitDir,
    vendorUnitDirs: [],
    launchdAgentsDir: agentsDir,
    launchdLogRoot: logRoot,
    policyDir,
    stateRoot,
    effectiveUid: () => (platform === 'linux' ? 0 : 501),
    which: (name) => (name === 'bun' ? bunBin : null),
    lookupPasswd: async () => ({ name: 'devuser', uid: 1000, gid: 1000 }),
    lookupGroup: async () => ({ name: 'devgroup', gid: 1000 }),
    previewIdentity: () => ({ user: 'devuser', group: 'devgroup' }),
    runSystemctl: async (args) => {
      systemctlCalls.push([...args]);
      return okOutcome();
    },
    runLaunchctl: async (args) => {
      launchctlCalls.push([...args]);
      const [sub, target] = args;
      if (sub === 'print' && target !== undefined) {
        const label = target.split('/').at(-1) ?? target;
        if (!loadedLabels.has(label)) {
          return {
            exitCode: LAUNCHCTL_NO_SUCH_SERVICE,
            signal: null,
            descendantsStopped: false,
            stdout: encoder.encode(''),
            stderr: encoder.encode('Could not find service'),
          };
        }
        const plistPath = path.join(agentsDir, `${label}.plist`);
        return okOutcome(
          `gui/501/${label} = {\n\tpath = ${plistPath}\n\tstate = running\n\tpid = 4242\n\truns = 1\n}\n`,
        );
      }
      if (sub === 'bootstrap' && args[2] !== undefined) {
        const label = path.basename(args[2], '.plist');
        loadedLabels.add(label);
        return okOutcome();
      }
      if (sub === 'bootout' && target !== undefined) {
        const label = target.split('/').at(-1) ?? target;
        loadedLabels.delete(label);
        return okOutcome();
      }
      return okOutcome();
    },
    readLaunchdProcessMetrics: async () => ({
      memoryCurrentBytes: 1024,
      cpuUsageNSec: null,
      startedAt: '2026-12-19T18:00:00.000Z',
    }),
    retirePreviousBundle: async () => {},
    signedLaunchdLauncher: async () => fixtureLaunchdLauncher(homeDir),
    showUnits: async (units) =>
      new Map(
        units.map((unit) => {
          const unitPath = path.join(unitDir, unit);
          const present = existsSync(unitPath);
          return [
            unit,
            {
              unit,
              loadState: present ? 'loaded' : 'not-found',
              activeState: present ? 'active' : 'inactive',
              subState: present ? 'running' : 'dead',
              fragmentPath: present ? unitPath : '',
              mainPid: present ? 4242 : null,
              memoryCurrentBytes: present ? 1024 : null,
            },
          ];
        }),
      ),
    runJournalctlCapture: async () => okOutcome(),
    runJournalctlFollow: async () => 0,
    followLogFiles: async () => 0,
    probeHttp: async () => ({ ok: true, status: 200 }),
    readMemoryPauses: async () => ({
      status: 'unmanaged',
      observedAt: '2026-12-19T18:00:00.000Z',
    }),
    probePort: async () => 'free',
    listeningPorts: async () => [],
    listeningPortsForPid: async () => [],
    now: () => new Date('2026-12-19T18:00:00.000Z'),
    sleep: async () => {},
  };
}

describe('multi-profile cross-platform dev stands', () => {
  test('validates darwin .app spaces, optional memoryPause, bare unit, processType, and refuses invalid combinations on Linux', () => {
    const valid = defineDevStand({
      id: 'studio',
      deploymentEnvironment: 'local',
      roles: [
        {
          id: 'api',
          platforms: ['linux'],
          profiles: ['server'],
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'api'] },
          memoryPause: { mode: 'pausable', reason: 'dev api' },
        },
        {
          id: 'desktop-helper',
          unit: 'studio-helper',
          platforms: ['darwin'],
          profiles: ['mac'],
          processType: 'Interactive',
          boot: 'manual',
          cwd: '.',
          command: {
            executable: '/Applications/Studio Helper.app/Contents/MacOS/Studio Helper',
            args: ['--serve'],
          },
        },
      ],
    });
    expect(valid.deploymentEnvironment).toBe('local');
    expect(valid.roles[1]?.memoryPause).toBeUndefined();
    expect(valid.roles[1]?.boot).toBe('manual');
    expect(valid.roles[1]?.processType).toBe('Interactive');

    // Negative: .app with whitespace on linux-capable role refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'bad-app',
            cwd: '.',
            command: {
              executable: '/Applications/Studio Helper.app/Contents/MacOS/Studio Helper',
              args: [],
            },
            memoryPause: { mode: 'keep', reason: 'test' },
          },
        ],
      }),
    ).toThrow('dev-stand-declaration-invalid');

    // Negative: processType on linux-only role refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'api',
            platforms: ['linux'],
            processType: 'Interactive',
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'api'] },
            memoryPause: { mode: 'keep', reason: 'test' },
          },
        ],
      }),
    ).toThrow('processType');

    // Negative: processName is at most as long as macOS shows
    const named = (platforms: ('linux' | 'darwin')[], processName: string) => () =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'api',
            platforms,
            processName,
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'api'] },
            memoryPause: { mode: 'keep', reason: 'test' },
          },
        ],
      });
    expect(named(['linux', 'darwin'], 'a'.repeat(31))).not.toThrow();
    expect(named(['linux', 'darwin'], 'a'.repeat(32))).toThrow('processName');
    expect(named(['linux'], 'api')).not.toThrow();

    // Negative: missing memoryPause on linux-capable role refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'api',
            platforms: ['linux'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'api'] },
          },
        ],
      }),
    ).toThrow('memoryPause');

    // Negative: Linux job without memoryPause: keep refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'migrate',
            platforms: ['linux'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'migrate'] },
            job: { timeoutMs: 30_000 },
            memoryPause: { mode: 'pausable', reason: 'bad' },
          },
        ],
      }),
    ).toThrow('memoryPause');

    // Negative: bare unit without .service on linux role refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'api',
            unit: 'studio-api',
            platforms: ['linux'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'api'] },
            memoryPause: { mode: 'keep', reason: 'test' },
          },
        ],
      }),
    ).toThrow('.service');

    // Negative: duplicate resolved launchd label (foo vs foo.service) refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'a',
            unit: 'studio-dup',
            platforms: ['darwin'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'a'] },
          },
          {
            id: 'b',
            unit: 'studio-dup.service',
            platforms: ['darwin'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'b'] },
          },
        ],
      }),
    ).toThrow('duplicate resolved macOS launchd label');

    // Negative: dependsOn violating platforms(A) ⊆ platforms(B) refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'api',
            platforms: ['linux'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'api'] },
            memoryPause: { mode: 'keep', reason: 'api' },
          },
          {
            id: 'web',
            platforms: ['linux', 'darwin'],
            dependsOn: ['api'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'web'] },
            memoryPause: { mode: 'pausable', reason: 'web' },
          },
        ],
      }),
    ).toThrow('does not support "darwin"');

    // Negative: dependsOn violating profile closure refused
    expect(() =>
      defineDevStand({
        id: 'studio',
        roles: [
          {
            id: 'a',
            platforms: ['linux'],
            profiles: ['web'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'a'] },
            memoryPause: { mode: 'keep', reason: 'a' },
          },
          {
            id: 'b',
            platforms: ['linux'],
            profiles: ['mobile'],
            dependsOn: ['a'],
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'b'] },
            memoryPause: { mode: 'keep', reason: 'b' },
          },
        ],
      }),
    ).toThrow('does not belong to "mobile"');
  });

  test('up/apply --profile isolates sibling profiles from stale cleanup and syncs release-memory over all OS roles', async () => {
    const root = await roots('multi-profile-');
    const repoRoot = path.join(root, 'repo');
    const bunBin = process.execPath;
    await mkdir(repoRoot, { recursive: true });

    const declaration = defineDevStand({
      id: 'multi',
      deploymentEnvironment: 'local',
      roles: [
        {
          id: 'shared',
          platforms: ['linux', 'darwin'],
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'shared'] },
          memoryPause: { mode: 'keep', reason: 'shared core' },
        },
        {
          id: 'web',
          platforms: ['linux', 'darwin'],
          profiles: ['web'],
          dependsOn: ['shared'],
          boot: 'manual',
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'web'] },
          memoryPause: { mode: 'pausable', reason: 'web' },
        },
        {
          id: 'mobile',
          platforms: ['linux', 'darwin'],
          profiles: ['mobile'],
          dependsOn: ['shared'],
          processType: 'Interactive',
          processName: 'mobile-short',
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'mobile'] },
          memoryPause: { mode: 'pausable', reason: 'mobile' },
        },
      ],
    });

    // Linux: apply all roles first, then apply --profile web -> mobile unit NOT deleted!
    const linuxRoot = path.join(root, 'linux');
    await mkdir(path.join(linuxRoot, 'etc'), { recursive: true });
    const systemctlCalls: string[][] = [];
    const linuxDriver = createFakeDriver({
      root: linuxRoot,
      platform: 'linux',
      bunBin,
      systemctlCalls,
      launchctlCalls: [],
    });

    const fullApply = await applyDevStand({
      declaration,
      repoRoot,
      driver: linuxDriver,
      user: 'devuser',
      group: 'devgroup',
    });
    expect(fullApply.units.map((u) => u.roleId)).toEqual(['shared', 'web', 'mobile']);
    // manual role 'web' must NOT be passed to systemctl enable!
    const enableCalls = systemctlCalls.filter((args) => args[0] === 'enable');
    expect(enableCalls.flat()).not.toContain('multi-web-dev.service');
    expect(enableCalls.flat()).toContain('multi-shared-dev.service');
    expect(enableCalls.flat()).toContain('multi-mobile-dev.service');

    // deploymentEnvironment: 'local' stamped in unit and read back by discovery
    const sharedUnitBytes = await readFile(
      path.join(linuxDriver.systemdUnitDir, 'multi-shared-dev.service'),
      'utf8',
    );
    expect(parseDevStandOwnership(sharedUnitBytes)?.environment).toBe('local');
    const discoveredLinux = await discoverManagedSystemdDevStands({
      systemdUnitDir: linuxDriver.systemdUnitDir,
    });
    expect(discoveredLinux.entries.find((e) => e.roleId === 'shared')?.environment).toBe(
      'local',
    );

    // Now apply --profile web: must leave mobile unit intact and release-memory keeps mobile!
    systemctlCalls.length = 0;
    const webApply = await applyDevStand({
      declaration,
      repoRoot,
      profile: 'web',
      driver: linuxDriver,
      user: 'devuser',
      group: 'devgroup',
    });
    expect(webApply.units.map((u) => u.roleId)).toEqual(['shared', 'web']);
    expect(webApply.staleUnits).toEqual([]);
    expect(
      (
        await stat(path.join(linuxDriver.systemdUnitDir, 'multi-mobile-dev.service'))
      ).isFile(),
    ).toBe(true);
    const releaseMemoryText = await readFile(
      path.join(linuxDriver.policyDir, NODE_SETTINGS_FILE),
      'utf8',
    );
    expect(releaseMemoryText).toContain('multi-mobile-dev.service');
    expect(releaseMemoryText).toContain('multi-web-dev.service');

    // macOS: apply all, then up --profile web -> mobile plist NOT deleted; web has RunAtLoad=false + disableAtBoot!
    const macRoot = path.join(root, 'mac');
    const launchctlCalls: string[][] = [];
    const loadedLabels = new Set<string>();
    const macDriver = createFakeDriver({
      root: macRoot,
      platform: 'darwin',
      bunBin,
      systemctlCalls: [],
      launchctlCalls,
      loadedLabels,
    });
    await applyDevStand({ declaration, repoRoot, driver: macDriver });
    const mobilePlistFile = path.join(
      macDriver.launchdAgentsDir,
      devStandLaunchdPlistFilename('multi-mobile-dev.service'),
    );
    const webPlistFile = path.join(
      macDriver.launchdAgentsDir,
      devStandLaunchdPlistFilename('multi-web-dev.service'),
    );
    const mobilePlistXml = await readFile(mobilePlistFile, 'utf8');
    const webPlistXml = await readFile(webPlistFile, 'utf8');
    expect(mobilePlistXml).toMatch(
      /<key>DEVKIT_PROCESS_NAME<\/key>\s*<string>mobile-short<\/string>/u,
    );
    expect(parsePlistDict(mobilePlistXml).get('ProcessType')).toEqual({
      kind: 'string',
      value: 'Interactive',
    });
    expect(parsePlistDict(mobilePlistXml).get('RunAtLoad')).toEqual({
      kind: 'boolean',
      value: true,
    });
    expect(parsePlistDict(webPlistXml).get('RunAtLoad')).toEqual({
      kind: 'boolean',
      value: false,
    });
    expect(parseLaunchdDevStandOwnership(webPlistXml)).toMatchObject({
      environment: 'local',
      boot: 'manual',
    });
    const discoveredMac = await discoverManagedLaunchdDevStands({
      launchdAgentsDir: macDriver.launchdAgentsDir,
    });
    expect(discoveredMac.entries.find((e) => e.roleId === 'web')?.environment).toBe(
      'local',
    );

    // up --profile web on macOS: does not delete mobile plist, kickstarts manual 'web' and disables at boot
    launchctlCalls.length = 0;
    const macUp = await upDevStand({
      declaration,
      repoRoot,
      profile: 'web',
      driver: macDriver,
    });
    expect(macUp.startedWaves.flat()).toEqual([
      'multi-shared-dev.service',
      'multi-web-dev.service',
    ]);
    expect((await stat(mobilePlistFile)).isFile()).toBe(true);
    expect(
      launchctlCalls.some(
        (args) =>
          args[0] === 'disable' &&
          args[1]?.endsWith('com.stitchdevkit.dev.multi-web-dev'),
      ),
    ).toBe(true);

    // down --persist on macOS: disables selected roles and returns them in offAtBoot (including already stopped)
    launchctlCalls.length = 0;
    const macDown = await downDevStand({
      declaration,
      repoRoot,
      driver: macDriver,
      persist: true,
    });
    expect(macDown.offAtBoot).toEqual([
      'multi-shared-dev.service',
      'multi-web-dev.service',
      'multi-mobile-dev.service',
    ]);
    expect(launchctlCalls.filter((args) => args[0] === 'disable')).toHaveLength(3);

    // Negative controls: unknown profile and no roles for platform
    await expect(
      explainDevStand({
        declaration,
        repoRoot,
        profile: 'nonexistent',
        driver: linuxDriver,
      }),
    ).rejects.toMatchObject({
      code: 'dev-stand-unknown-profile',
    } satisfies Partial<DevStandRunnerRefusal>);

    const macOnlyStand = defineDevStand({
      id: 'mac-only',
      roles: [
        {
          id: 'desktop',
          platforms: ['darwin'],
          cwd: '.',
          command: { executable: 'bun', args: ['run', 'desktop'] },
        },
      ],
    });
    await expect(
      explainDevStand({
        declaration: macOnlyStand,
        repoRoot,
        driver: linuxDriver,
      }),
    ).rejects.toMatchObject({
      code: 'dev-stand-no-roles-for-platform',
    } satisfies Partial<DevStandRunnerRefusal>);
  });

  test('defineApp filters roles by OS before reserving development ports', async () => {
    const root = await roots('from-app-os-ports-');
    const repoRoot = path.join(root, 'repo');
    const stateRoot = path.join(root, 'state');
    const policyDir = path.join(root, 'policy');
    await mkdir(repoRoot, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await mkdir(policyDir, { recursive: true });

    const app = defineApp({
      id: 'cross-app',
      roles: {
        api: bunApi({
          dir: '.',
          dev: { platforms: ['linux'] },
        }),
        'mac-proxy': bunApi({
          dir: '.',
          dev: {
            platforms: ['darwin'],
            processType: 'Interactive',
            processName: 'proxy',
            boot: 'manual',
          },
        }),
        worker: bunWorker({
          dir: '.',
          dev: { platforms: ['linux', 'darwin'] },
        }),
      },
      dev: { deploymentEnvironment: 'local' },
    });

    const linuxStand = await devStandFromApp({
      candidate: app,
      projectRoot: repoRoot,
      stateRoot,
      policyDir,
      persistReservations: false,
      platform: 'linux',
    });
    expect(linuxStand.declaration.roles.map((r) => r.id)).toEqual(['api', 'worker']);
    expect(linuxStand.declaration.deploymentEnvironment).toBe('local');
    expect(linuxStand.identity.environment).toBe('local');
    expect(Object.keys(linuxStand.issuedPorts)).toEqual(['api']);

    const macStand = await devStandFromApp({
      candidate: app,
      projectRoot: repoRoot,
      stateRoot,
      policyDir,
      persistReservations: false,
      platform: 'darwin',
    });
    expect(macStand.declaration.roles.map((r) => r.id)).toEqual(['mac-proxy', 'worker']);
    expect(Object.keys(macStand.issuedPorts)).toEqual(['mac-proxy']);
    expect(macStand.declaration.roles[0]?.processType).toBe('Interactive');
    expect(macStand.declaration.roles[0]?.processName).toBe('proxy');
    expect(macStand.declaration.roles[0]?.boot).toBe('manual');
    expect(macStand.declaration.roles[0]?.memoryPause).toBeUndefined();
  });
});
