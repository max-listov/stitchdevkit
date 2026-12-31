import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { renderRuntimeOwnerPlist } from '../src/host-apps/install/darwin-units.ts';
import {
  activateLinuxUpdateTimer,
  reconcileResidentSystemd,
  renderBootUnit,
  renderReadServiceUnit,
  UPDATE_TIMER,
} from '../src/host-apps/install/linux-units.ts';
import {
  ensureHostAppsStateRoot,
  resolveInstalledProfile,
} from '../src/host-apps/install/profile.ts';
import {
  assertDevkitEntryOwned,
  retiredManagedCommandLinks,
} from '../src/host-apps/install/surface-binary.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { residentInstallTransaction } from '../src/node/resident/install-transaction.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import {
  forgetResidentRuntimeEnvironment,
  RESIDENT_RUNTIME_ENVIRONMENT,
} from '../src/node/resident/resident-runtime-environment.ts';
import { xml } from '../src/node/update/launch-agent.ts';

const tempRoot = temporaryRoots();

describe('the units the installer writes say what they are meant to', () => {
  test('the boot reconcile may write exactly its state root and the systemd drop-ins it owns', () => {
    const unit = renderBootUnit();
    expect(unit).toContain('ExecStart=/usr/local/bin/apps reconcile --json');
    expect(unit).toContain('ReadWritePaths=/var/lib/stitchdevkit /etc/systemd/system');
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toContain('WantedBy=multi-user.target');
  });

  test('the resident read service shares the host temporary directories and writes only the engine state', async () => {
    const targetRoot = await tempRoot('host-apps-units-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const unit = renderReadServiceUnit({
      executable: '/lib/stitchdevkit/1.2.3/node-read-service',
      paths,
      targetRoot: '/',
    });
    expect(unit).toContain('ExecStart=/lib/stitchdevkit/1.2.3/node-read-service');
    expect(unit).toContain('PrivateTmp=false');
    expect(unit).toContain('ReadWritePaths=/var/lib/stitchdevkit');
    expect(unit).toContain('ProtectHome=read-only');
    expect(unit).toContain('RuntimeDirectoryMode=0750');
  });

  test('a host root names the runtime switches and the consumer authority socket; a host-shaped root names every socket and itself', async () => {
    const targetRoot = await tempRoot('host-apps-units-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const environmentLines = (unit: string) =>
      unit.split('\n').filter((line) => line.startsWith('Environment='));
    const onHost = renderReadServiceUnit({ executable: '/x', paths, targetRoot: '/' });
    const shaped = renderReadServiceUnit({ executable: '/x', paths, targetRoot });
    expect(environmentLines(onHost)).toEqual([
      'Environment="BUN_GC_TIMER_DISABLE=1"',
      'Environment="MIMALLOC_SCAVENGER=0"',
      `Environment=${JSON.stringify(`DEVKIT_CONSUMER_UPDATE_AUTHORITY_SOCKET=${paths.consumerUpdateAuthoritySocket}`)}`,
    ]);
    expect(environmentLines(shaped)).toHaveLength(7);
    expect(shaped).toContain('Environment="BUN_GC_TIMER_DISABLE=1"');
    expect(shaped).toContain('Environment="MIMALLOC_SCAVENGER=0"');
    expect(shaped).toContain(JSON.stringify(`DEVKIT_NODE_ROOT=${targetRoot}`));
  });

  test('the runtime switches are for the reader and not for the programs it starts', () => {
    const environment: Record<string, string | undefined> = {
      ...RESIDENT_RUNTIME_ENVIRONMENT,
      PATH: '/usr/bin',
    };
    forgetResidentRuntimeEnvironment(environment);
    expect(environment).toEqual({ PATH: '/usr/bin' });
    /* A value somebody else gave stays. */
    const own = { MIMALLOC_SCAVENGER: '1' };
    forgetResidentRuntimeEnvironment(own);
    expect(own).toEqual({ MIMALLOC_SCAVENGER: '1' });
  });

  test('a percent sign in a value is doubled, because systemd reads it as a specifier', async () => {
    const targetRoot = await tempRoot('host-apps-%-units-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const unit = renderReadServiceUnit({ executable: '/x', paths, targetRoot });
    expect(unit).toContain('host-apps-%%-units-');
    expect(unit).not.toMatch(/Environment=.*[^%]%[^%]/u);
  });

  test('the runtime owner agent escapes XML, emits AssociatedBundleIdentifiers for the signed bundle, and lists the log files only when it has a log root', async () => {
    const targetRoot = await tempRoot('host-apps-plist-');
    const paths = hostAppsPlatformPaths({
      platform: 'darwin',
      targetRoot,
      homeDirectory: targetRoot,
    });
    const parsePlist = async (plistXml: string) => {
      const child = await runProcess(
        [
          'python3',
          '-c',
          'import plistlib,json,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))',
        ],
        process.cwd(),
        { stdin: new TextEncoder().encode(plistXml) },
      );
      expect(child.exitCode, child.stderr).toBe(0);
      return JSON.parse(child.stdout);
    };
    const quiet = renderRuntimeOwnerPlist({
      executable: '/lib/<odd>&"name"/node-read-service',
      paths,
      targetRoot: '/',
      outLog: null,
      errorLog: null,
    });
    expect(quiet).toContain('/lib/&lt;odd&gt;&amp;&quot;name&quot;/node-read-service');
    const parsedQuiet = await parsePlist(quiet);
    expect(parsedQuiet.Label).toBe('com.stitchdevkit.runtime-owner');
    expect(parsedQuiet.AssociatedBundleIdentifiers).toEqual(['com.stitchdevkit.agent']);
    expect(parsedQuiet.ProgramArguments).toEqual([
      paths.bundleExecutable,
      '/lib/<odd>&"name"/node-read-service',
    ]);
    expect(parsedQuiet.ThrottleInterval).toBe(1);
    expect(parsedQuiet.EnvironmentVariables.BUN_GC_TIMER_DISABLE).toBe('1');
    expect(parsedQuiet.EnvironmentVariables.MIMALLOC_SCAVENGER).toBe('0');
    expect(parsedQuiet.RunAtLoad).toBe(true);
    expect(parsedQuiet.KeepAlive).toBe(true);
    expect(quiet).not.toContain('StandardOutPath');
    expect(quiet).not.toContain('StandardErrorPath');

    const direct = renderRuntimeOwnerPlist({
      executable: '/x',
      bundleExecutable: null,
      paths,
      targetRoot: '/',
      outLog: null,
      errorLog: null,
    });
    const parsedDirect = await parsePlist(direct);
    expect(parsedDirect.ProgramArguments).toEqual(['/x']);
    expect(parsedDirect.AssociatedBundleIdentifiers).toBeUndefined();

    const logged = renderRuntimeOwnerPlist({
      executable: '/x',
      paths,
      targetRoot,
      outLog: '/logs/out.log',
      errorLog: '/logs/err.log',
    });
    const parsedLogged = await parsePlist(logged);
    expect(parsedLogged.StandardOutPath).toBe('/logs/out.log');
    expect(parsedLogged.StandardErrorPath).toBe('/logs/err.log');
    expect(logged).toContain(`<string>${xml(targetRoot)}</string>`);
  });

  test('Darwin resident rollback detects a wrapped bundle launcher when HOME contains XML special characters', async () => {
    const targetRoot = await tempRoot.shortRoot('am');
    const homeDirectory = '/Users/A&B';
    const paths = hostAppsPlatformPaths({
      platform: 'darwin',
      targetRoot,
      homeDirectory,
    });
    const unit = paths.readServiceUnit;
    const bundleExecutable = paths.bundleExecutable;
    if (!unit || !bundleExecutable)
      throw new Error('Expected Darwin resident plist and bundle paths');
    const previousRoot = path.join(paths.libraryRoot, '0.285.0');
    const previousExecutable = path.join(previousRoot, 'node-read-service');
    await mkdir(previousRoot, { recursive: true });
    await mkdir(paths.stateRoot, { recursive: true });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await mkdir(path.dirname(unit), { recursive: true });
    await mkdir(path.dirname(paths.residentReadSocket), { recursive: true });
    await symlink(previousRoot, path.join(paths.libraryRoot, 'current'));
    await writeFile(
      paths.profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'launchd',
        nodeId: 'mac-xml-rollback',
        environment: 'development',
        stateRoot: paths.stateRoot,
      })}\n`,
    );
    await writeFile(
      unit,
      renderRuntimeOwnerPlist({
        executable: previousExecutable,
        bundleExecutable,
        paths,
        targetRoot,
        outLog: null,
        errorLog: null,
      }),
    );

    let loaded = true;
    const resident = await startResidentNodeReadService({
      profileFile: paths.profileFile,
      socketPath: paths.residentReadSocket,
    });
    try {
      const transaction = residentInstallTransaction({
        paths,
        platform: 'darwin',
        restoreResident: true,
        launchd: {
          run: async (command) => {
            if (command.args[0] === 'bootout') loaded = false;
          },
          capture: async (command) => {
            if (command.args[0] === 'bootstrap') {
              loaded = true;
              return { exitCode: 0, stdout: '', stderr: '' };
            }
            if (!loaded)
              return { exitCode: 113, stdout: '', stderr: 'service not found' };
            return {
              exitCode: 0,
              stdout: [
                'gui/501/com.stitchdevkit.runtime-owner = {',
                '\tstate = running',
                `\tprogram = ${bundleExecutable}`,
                '\targuments = {',
                `\t\t${bundleExecutable}`,
                `\t\t${previousExecutable}`,
                '\t}',
                '\tpid = 4321',
                '}',
              ].join('\n'),
              stderr: '',
            };
          },
          sleep: async () => {},
        },
      });
      await transaction.begin([path.join(paths.libraryRoot, 'current'), unit]);
      transaction.beginSwitch();
      await writeFile(unit, 'modified-new-generation-plist');
      await transaction.recover();
    } finally {
      await resident.close();
    }
  });
});

describe('the resident reader is proven to run the new generation', () => {
  const EXPECTED = '/lib/stitchdevkit/1.2.3/stitchdevkit-node';

  interface Manager {
    seam: NonNullable<Parameters<typeof reconcileResidentSystemd>[0]['systemd']>;
    commands: string[][];
    sleeps: number;
  }

  /** A manager that answers each `show` from `shows` in turn, then keeps answering the last. */
  function manager(
    shows: { exitCode: number; stdout: string }[],
    executableOf: (pid: number) => Promise<string>,
  ): Manager {
    const state: Manager = {
      commands: [],
      sleeps: 0,
      seam: {
        run: async (input) => {
          state.commands.push(input.args);
        },
        capture: async (input) => {
          state.commands.push(input.args);
          const answer = shows[Math.min(state.commands.length - 3, shows.length - 1)];
          return {
            stdout: answer?.stdout ?? '',
            stderr: '',
            exitCode: answer?.exitCode ?? 1,
          };
        },
        readExecutable: executableOf,
        sleep: async () => {
          state.sleeps += 1;
        },
      },
    };
    return state;
  }
  const active = (pid: number) => ({
    exitCode: 0,
    stdout: `ActiveState=active\nMainPID=${pid}\n`,
  });

  test('the manager is reconciled, restarted, and the final process is the new binary', async () => {
    const host = manager([active(4242)], async () => EXPECTED);
    const activation = await reconcileResidentSystemd({
      systemd: host.seam,
      expectedExecutable: EXPECTED,
      version: '1.2.3',
    });
    expect(activation).toEqual({
      status: 'reconciled',
      manager: 'systemd',
      executable: EXPECTED,
      generation: '1.2.3',
      pid: 4242,
    });
    expect(host.commands.slice(0, 2)).toEqual([
      ['daemon-reload'],
      ['restart', 'stitchdevkit-node-read.service'],
    ]);
    expect(host.sleeps).toBe(0);
  });

  test('an executable that was replaced while the process kept running still counts as that binary', async () => {
    const host = manager([active(7)], async () => `${EXPECTED} (deleted)`);
    const activation = await reconcileResidentSystemd({
      systemd: host.seam,
      expectedExecutable: EXPECTED,
      version: '1.2.3',
    });
    expect(activation.executable).toBe(`${EXPECTED} (deleted)`);
  });

  test('a service still starting is polled again until it is active', async () => {
    const host = manager(
      [
        { exitCode: 0, stdout: 'ActiveState=activating\nMainPID=0\n' },
        { exitCode: 0, stdout: 'ActiveState=active\nMainPID=0\n' },
        active(99),
      ],
      async () => EXPECTED,
    );
    const activation = await reconcileResidentSystemd({
      systemd: host.seam,
      expectedExecutable: EXPECTED,
      version: '1.2.3',
    });
    expect(activation.pid).toBe(99);
    expect(host.sleeps).toBe(2);
  });

  test('a process running another binary is refused after the bounded wait, naming both', async () => {
    const host = manager(
      [active(5)],
      async () => '/lib/stitchdevkit/1.0.0/stitchdevkit-node',
    );
    await expect(
      reconcileResidentSystemd({
        systemd: host.seam,
        expectedExecutable: EXPECTED,
        version: '1.2.3',
      }),
    ).rejects.toThrow(
      `resident-node-read-executable-mismatch: expected ${EXPECTED}, observed /lib/stitchdevkit/1.0.0/stitchdevkit-node`,
    );
    expect(host.sleeps).toBe(99);
  });

  test('a process whose executable cannot be read is reported as unavailable', async () => {
    const host = manager([active(5)], async () => {
      throw new Error('no such process');
    });
    await expect(
      reconcileResidentSystemd({
        systemd: host.seam,
        expectedExecutable: EXPECTED,
        version: '1.2.3',
      }),
    ).rejects.toThrow('observed unavailable');
  });

  test('a service that never becomes active is refused with the generic activation failure', async () => {
    const host = manager(
      [{ exitCode: 0, stdout: 'ActiveState=failed\nMainPID=0\n' }],
      async () => EXPECTED,
    );
    await expect(
      reconcileResidentSystemd({
        systemd: host.seam,
        expectedExecutable: EXPECTED,
        version: '1.2.3',
      }),
    ).rejects.toThrow('resident-node-read-activation-failed');
    expect(host.sleeps).toBe(99);
  });

  test('a failing systemctl is never read as an active service', async () => {
    const host = manager(
      [{ exitCode: 1, stdout: 'ActiveState=active\nMainPID=5\n' }],
      async () => EXPECTED,
    );
    await expect(
      reconcileResidentSystemd({
        systemd: host.seam,
        expectedExecutable: EXPECTED,
        version: '1.2.3',
      }),
    ).rejects.toThrow('resident-node-read-activation-failed');
  });
});

describe('the Linux update timer is started and proven active', () => {
  const TIMER_PATH = '/etc/systemd/system/stitchdevkit-apps-update.timer';

  function timerManager(shows: { exitCode: number; stdout: string }[]) {
    const commands: string[][] = [];
    let sleeps = 0;
    let captures = 0;
    const seam: NonNullable<Parameters<typeof activateLinuxUpdateTimer>[0]['systemd']> = {
      run: async (input) => {
        commands.push(input.args);
      },
      capture: async (input) => {
        commands.push(input.args);
        const answer = shows[Math.min(captures, shows.length - 1)];
        captures += 1;
        return {
          stdout: answer?.stdout ?? '',
          stderr: '',
          exitCode: answer?.exitCode ?? 1,
        };
      },
      sleep: async () => {
        sleeps += 1;
      },
    };
    return { seam, commands, getSleeps: () => sleeps };
  }

  test('starts the timer, polls until active, parses nextRunAt, and notifies onStarted', async () => {
    const host = timerManager([
      { exitCode: 0, stdout: 'ActiveState=activating\nNextElapseUSecRealtime=\n' },
      {
        exitCode: 0,
        stdout:
          'ActiveState=active\nNextElapseUSecRealtime=Sun 2026-12-06 14:30:00 UTC\n',
      },
    ]);
    let startedNotified = 0;
    const scheduler = await activateLinuxUpdateTimer({
      systemd: host.seam,
      updateTimerPath: TIMER_PATH,
      onStarted: () => {
        startedNotified += 1;
      },
    });
    expect(startedNotified).toBe(1);
    expect(host.commands[0]).toEqual(['start', UPDATE_TIMER]);
    expect(host.commands[1]).toEqual([
      'show',
      UPDATE_TIMER,
      '--no-pager',
      '--property=ActiveState',
      '--property=NextElapseUSecRealtime',
      '--timestamp=utc',
    ]);
    expect(host.getSleeps()).toBe(1);
    expect(scheduler).toEqual({
      manager: 'systemd',
      unit: TIMER_PATH,
      status: 'scheduled',
      intervalSeconds: 900,
      nextRunAt: '2026-12-06T14:30:00.000Z',
      detail: 'The systemd timer is enabled and active.',
    });
  });

  test('refuses fail-closed when the timer remains inactive or systemctl show fails', async () => {
    const inactive = timerManager([{ exitCode: 0, stdout: 'ActiveState=inactive\n' }]);
    await expect(
      activateLinuxUpdateTimer({
        systemd: inactive.seam,
        updateTimerPath: TIMER_PATH,
      }),
    ).rejects.toThrow(
      'node-update-timer-activation-failed: expected active, observed inactive',
    );
    expect(inactive.getSleeps()).toBe(19);

    const errored = timerManager([{ exitCode: 1, stdout: 'ActiveState=active\n' }]);
    await expect(
      activateLinuxUpdateTimer({
        systemd: errored.seam,
        updateTimerPath: TIMER_PATH,
      }),
    ).rejects.toThrow(
      'node-update-timer-activation-failed: expected active, observed exit-1',
    );
  });
});

describe('the command links of a generation are retired only when they are this library’s', () => {
  /** A library with generation 1.2.3 whose commands are links to one binary, and a bin directory. */
  async function library() {
    const root = await tempRoot('host-apps-links-');
    const libraryRoot = path.join(root, 'lib');
    const binRoot = path.join(root, 'bin');
    await mkdir(path.join(libraryRoot, '1.2.3'), { recursive: true });
    await mkdir(binRoot, { recursive: true });
    await symlink('stitchdevkit-node', path.join(libraryRoot, '1.2.3', 'old-command'));
    await symlink('stitchdevkit-node', path.join(libraryRoot, '1.2.3', 'kept-command'));
    await symlink('somewhere-else', path.join(libraryRoot, '1.2.3', 'foreign-target'));
    return { root, libraryRoot, binRoot };
  }

  test('a link to a retired command of a generation is retired, and a current or foreign one is left', async () => {
    const { root, libraryRoot, binRoot } = await library();
    await symlink(
      path.join(libraryRoot, '1.2.3', 'old-command'),
      path.join(binRoot, 'old-command'),
    );
    await symlink(
      path.join(libraryRoot, '1.2.3', 'kept-command'),
      path.join(binRoot, 'kept-command'),
    );
    await symlink(
      path.join(libraryRoot, '1.2.3', 'foreign-target'),
      path.join(binRoot, 'foreign-target'),
    );
    await symlink(path.join(root, 'elsewhere'), path.join(binRoot, 'not-ours'));
    await writeFile(path.join(binRoot, 'a-file'), 'x');
    expect(
      await retiredManagedCommandLinks({
        libraryRoot,
        binRoot,
        currentCommands: new Set(['kept-command']),
        multicallBinary: 'stitchdevkit-node',
      }),
    ).toEqual([path.join(binRoot, 'old-command')]);
  });

  test('a link into something that is not a version directory of the library is left alone', async () => {
    const { libraryRoot, binRoot } = await library();
    await mkdir(path.join(libraryRoot, 'current-notes'), { recursive: true });
    await symlink(
      'stitchdevkit-node',
      path.join(libraryRoot, 'current-notes', 'old-command'),
    );
    await symlink(
      path.join(libraryRoot, 'current-notes', 'old-command'),
      path.join(binRoot, 'old-command'),
    );
    expect(
      await retiredManagedCommandLinks({
        libraryRoot,
        binRoot,
        currentCommands: new Set(),
        multicallBinary: 'stitchdevkit-node',
      }),
    ).toEqual([]);
  });

  test('a missing bin directory retires nothing', async () => {
    const root = await tempRoot('host-apps-links-');
    expect(
      await retiredManagedCommandLinks({
        libraryRoot: path.join(root, 'lib'),
        binRoot: path.join(root, 'absent'),
        currentCommands: new Set(),
        multicallBinary: 'stitchdevkit-node',
      }),
    ).toEqual([]);
  });
});

describe('the devkit command is replaced only when the library owns it', () => {
  async function pathsWithEntry(
    entry: (devkit: string, libraryRoot: string) => Promise<void>,
  ) {
    const targetRoot = await tempRoot('host-apps-devkit-');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const devkit = paths.nodeReleaseExecutables.devkit;
    if (!devkit) throw new Error('test-devkit-path-missing');
    await mkdir(path.dirname(devkit), { recursive: true });
    await entry(devkit, paths.libraryRoot);
    return paths;
  }

  test('no entry is fine', async () => {
    await assertDevkitEntryOwned(await pathsWithEntry(async () => {}));
  });

  test('a link into the library’s own devkit is fine', async () => {
    await assertDevkitEntryOwned(
      await pathsWithEntry(async (devkit, libraryRoot) => {
        await mkdir(path.join(libraryRoot, '1.0.0'), { recursive: true });
        await symlink(path.join(libraryRoot, '1.0.0', 'devkit'), devkit);
      }),
    );
  });

  test('a regular file, or a link to another owner’s program, is a conflict', async () => {
    const refusal = 'command-conflict';
    await expect(
      assertDevkitEntryOwned(
        await pathsWithEntry((devkit) => writeFile(devkit, '#!/bin/sh\n')),
      ),
    ).rejects.toMatchObject({ code: refusal });
    await expect(
      assertDevkitEntryOwned(
        await pathsWithEntry((devkit) => symlink('/usr/bin/true', devkit)),
      ),
    ).rejects.toMatchObject({ code: refusal });
  });

  test('a link into the library under another name is a conflict', async () => {
    await expect(
      assertDevkitEntryOwned(
        await pathsWithEntry(async (devkit, libraryRoot) => {
          await mkdir(path.join(libraryRoot, '1.0.0'), { recursive: true });
          await symlink(path.join(libraryRoot, '1.0.0', 'apps'), devkit);
        }),
      ),
    ).rejects.toMatchObject({ code: 'command-conflict' });
  });
});

describe('the node profile keeps what the operator wrote and states what the node can do', () => {
  async function node(platform: NodeJS.Platform, profile?: Record<string, unknown>) {
    const targetRoot = await tempRoot('host-apps-profile-');
    const paths = hostAppsPlatformPaths({
      platform,
      targetRoot,
      homeDirectory: targetRoot,
    });
    const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    await ensureHostAppsStateRoot(paths.stateRoot, owner);
    if (profile) {
      await mkdir(path.dirname(paths.profileFile), { recursive: true });
      await writeFile(paths.profileFile, JSON.stringify(profile));
    }
    return { targetRoot, paths };
  }
  const base = (stateRoot: string, extra: Record<string, unknown> = {}) => ({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'node-a',
    environment: 'production',
    stateRoot,
    ...extra,
  });

  test('a section the installer has no flag for survives the install', async () => {
    const { paths } = await node('linux');
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify(
        base(paths.stateRoot, { observableWorktreeRoots: ['/srv/worktrees'] }),
      ),
    );
    const resolved = await resolveInstalledProfile({
      installer: { packageRoot: '/unused' },
      platform: 'linux',
      paths,
      version: '1.2.3',
    });
    expect(resolved.profile.observableWorktreeRoots).toEqual(['/srv/worktrees']);
    expect(resolved.identity.nodeId).toBe('node-a');
    expect(resolved.capabilityIds).toContain('worktree-observation');
  });

  test('an installed profile the schema cannot read stops the install and names the file', async () => {
    const { paths } = await node('linux');
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify(base(paths.stateRoot, { someKeyFromANewerWriter: true })),
    );
    await expect(
      resolveInstalledProfile({
        installer: { packageRoot: '/unused' },
        platform: 'linux',
        paths,
        version: '1.2.3',
      }),
    ).rejects.toThrow(paths.profileFile);
  });

  test('a linux node claims the capabilities its declarations back and no others', async () => {
    const { paths } = await node('linux');
    const { capabilityIds } = await resolveInstalledProfile({
      installer: { packageRoot: '/unused', nodeId: 'node-b' },
      platform: 'linux',
      paths,
      version: '1.2.3',
    });
    expect(capabilityIds).toEqual([
      'release-log-follow',
      'resident-node-read',
      'host-apps-presentation-asset-read',
      'node-dev-stands-read',
      'node-traffic-switch-read',
      'node-release-live-log-read',
      'host-apps-catalog',
      'node-release-observation',
      'systemd',
    ]);
  });

  test('a macOS node runs no resident reader unless its profile declares a service that needs one', async () => {
    const { paths } = await node('darwin');
    const resolved = await resolveInstalledProfile({
      installer: { packageRoot: '/unused', nodeId: 'node-mac' },
      platform: 'darwin',
      paths,
      version: '1.2.3',
    });
    expect(resolved.residentReadInstalled).toBe(false);
    expect(resolved.capabilityIds).not.toContain('resident-node-read');
    expect(resolved.capabilityIds).not.toContain('host-apps-presentation-asset-read');
    expect(resolved.profile.mode).toBe('launchd');
  });

  test('a macOS node cannot be given a systemd profile', async () => {
    const { paths } = await node('darwin');
    await expect(
      resolveInstalledProfile({
        installer: {
          packageRoot: '/unused',
          nodeId: 'node-mac',
          profileMode: 'systemd',
        },
        platform: 'darwin',
        paths,
        version: '1.2.3',
      }),
    ).rejects.toThrow('macOS apps installation supports only launchd profile');
  });

  test('two route inputs are refused before the profile is built', async () => {
    const { paths } = await node('linux');
    await expect(
      resolveInstalledProfile({
        installer: {
          packageRoot: '/unused',
          nodeId: 'node-c',
          routes: { exposureAddresses: {}, credentialRoots: [] },
          exposureAddresses: {},
        },
        platform: 'linux',
        paths,
        version: '1.2.3',
      }),
    ).rejects.toThrow('host-apps-installer-route-input-conflict');
  });
});
