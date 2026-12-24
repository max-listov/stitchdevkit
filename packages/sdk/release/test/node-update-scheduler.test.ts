import { expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { parseLaunchctlPrint } from 'stitchkit/service-host';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import packageMetadata from '../../package.json';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { nodeUpdateExitCode } from '../src/node/update/contract.ts';
import {
  nodeUpdateLaunchEnvironment,
  renderNodeUpdateLaunchAgent,
} from '../src/node/update/launch-agent.ts';
import {
  activateNodeUpdateLaunchAgent,
  readNodeUpdateLaunchAgent,
} from '../src/node/update/launchd.ts';
import { prepareNodeUpdateLaunchAgent } from '../src/node/update/scheduler-install.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../src/node/update/scheduler-policy.ts';
import { readNodeUpdateScheduler } from '../src/node/update/scheduler-read.ts';
import { renderNodeSurfaceUpdateUnits } from '../src/node/update/surface-update-unit.ts';
import { readNodeUnitDeclarations } from '../src/runtime/target/unit-declarations.ts';
import { createUpdateLaunchd } from './fixtures/node-update-launchd.ts';
import { signedBundleStandIn } from './fixtures/signed-bundle.ts';

const tempRoot = temporaryRoots();
function unixUid(): number {
  const value = process.getuid?.();
  if (value === undefined) throw new Error('Test requires the Unix user identity');
  return value;
}
const uid = unixUid();

async function fixture() {
  const targetRoot = await tempRoot('devkit-auto-update-');
  const homeDirectory = '/Users/Example & User';
  const paths = hostAppsPlatformPaths({ targetRoot, homeDirectory, platform: 'darwin' });
  if (!paths.updateUnit) throw new Error('Expected LaunchAgent path');
  const launchd = createUpdateLaunchd({
    plist: paths.updateUnit,
    binRoot: paths.binRoot,
    launcher: paths.updateLauncher ?? '',
    bundleExecutable: paths.bundleExecutable,
  });
  const ensureBundle = signedBundleStandIn({
    bundlePath: paths.bundlePath ?? '',
    executablePath: paths.bundleExecutable ?? '',
  });
  const actions: Array<() => Promise<void>> = [];
  const install = async (activate = true) =>
    (
      await prepareNodeUpdateLaunchAgent({
        paths,
        uid,
        activate,
        controller: launchd.controller,
        onRollback: (action) => actions.push(action),
      })
    ).activate();
  return { targetRoot, homeDirectory, paths, launchd, actions, install, ensureBundle };
}

test('calendar plist parses as native XML, preserves spaced paths and supplies headless dependencies', async () => {
  const homeDirectory = '/Users/Example & User';
  const binRoot = `${homeDirectory}/.local/bin`;
  const bundleExecutable = `${homeDirectory}/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher`;
  const launcher = `${homeDirectory}/Library/Application Support/StitchDevKit/apps/launchers/node-update`;
  const log = `${homeDirectory}/Library/Application Support/StitchDevKit/apps/logs/node-update.log`;
  const xml = renderNodeUpdateLaunchAgent({
    homeDirectory,
    binRoot,
    launcher: { path: launcher, log, bundleExecutable },
  });
  const child = await runProcess(
    [
      'python3',
      '-c',
      'import plistlib,json,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))',
    ],
    process.cwd(),
    { stdin: new TextEncoder().encode(xml) },
  );
  const parsed = JSON.parse(child.stdout);
  expect(child.exitCode).toBe(0);
  expect(parsed.AssociatedBundleIdentifiers).toEqual(['com.stitchdevkit.agent']);
  expect(parsed.ProgramArguments).toEqual([bundleExecutable, launcher]);
  expect(parsed.StandardOutPath).toBe(log);
  expect(parsed.StandardErrorPath).toBe(log);
  expect(parsed.StartCalendarInterval).toEqual(
    [0, 15, 30, 45].map((Minute) => ({ Minute })),
  );
  expect(parsed.EnvironmentVariables).toEqual(
    nodeUpdateLaunchEnvironment(homeDirectory, binRoot),
  );
  expect(parsed.RunAtLoad).toBe(false);
  expect(parsed.KeepAlive).toBe(false);
  expect(parsed.EnvironmentVariables.PATH).toContain(`${homeDirectory}/.bun/bin`);

  const unwrapped = renderNodeUpdateLaunchAgent({
    homeDirectory,
    binRoot,
    launcher: { path: launcher, log },
  });
  expect(unwrapped).not.toContain('AssociatedBundleIdentifiers');
  expect(() =>
    renderNodeUpdateLaunchAgent({ homeDirectory: '/Users/bad\nname', binRoot }),
  ).toThrow();
});

test('preparation refuses a loaded scheduler with no original plist before creating it', async () => {
  const node = await fixture();
  node.launchd.state.loaded = true;
  await expect(
    prepareNodeUpdateLaunchAgent({
      paths: node.paths,
      uid,
      activate: true,
      controller: node.launchd.controller,
      onRollback: () => {},
    }),
  ).rejects.toThrow('scheduler-loaded-job-conflict');
  expect(await Bun.file(node.paths.updateUnit ?? '').exists()).toBeFalse();
  expect(node.launchd.calls.every((args) => args[0] === 'print')).toBeTrue();
});

test('deferred activation rechecks original loaded ownership and the prepared plist', async () => {
  for (const mutation of ['loaded', 'file']) {
    const node = await fixture();
    const ready = await prepareNodeUpdateLaunchAgent({
      paths: node.paths,
      uid,
      activate: true,
      controller: node.launchd.controller,
      onRollback: () => {},
    });
    expect(node.launchd.calls.every((args) => args[0] === 'print')).toBeTrue();
    if (mutation === 'loaded') node.launchd.state.loaded = true;
    else await writeFile(node.paths.updateUnit ?? '', 'foreign plist');
    await expect(ready.activate()).rejects.toThrow(
      mutation === 'loaded' ? 'scheduler-loaded-job-conflict' : 'scheduler-file-conflict',
    );
    expect(node.launchd.calls.every((args) => args[0] === 'print')).toBeTrue();
  }
});

test('a scheduled self-update keeps the loaded job and registers no rollback stop', async () => {
  const node = await fixture();
  expect((await node.install()).status).toBe('scheduled');
  expect(node.actions).toHaveLength(1);
  node.actions.splice(0); // The first successful installation commits its transaction.
  node.launchd.state.running = true;
  node.launchd.calls.splice(0);
  expect((await node.install()).status).toBe('scheduled');
  expect(node.actions).toHaveLength(0);
  expect(node.launchd.calls.every((args) => args[0] === 'print')).toBe(true);
});

test('a failed bootstrap is reported without accepting its wrapper exit code', async () => {
  const node = await fixture();
  node.launchd.state.bootstrapExit = 5;
  await expect(node.install()).rejects.toThrow('node-update-scheduler-bootstrap-failed');
  expect(node.launchd.state.loaded).toBe(false);
  for (const action of node.actions) await action();
});

test('activation requires the loaded plist, program and exact fixed arguments', async () => {
  const node = await fixture();
  await node.install();
  node.launchd.state.conflict = true;
  await expect(node.install()).rejects.toThrow(
    'node-update-scheduler-loaded-job-conflict',
  );
  expect(node.launchd.calls.filter((args) => args[0] === 'bootstrap')).toHaveLength(1);
});

test('an ambiguous launchctl refusal does not authorize bootstrap or overwrite', async () => {
  const node = await fixture();
  node.launchd.state.printExit = 1;
  await expect(node.install()).rejects.toThrow('launchd-read-unavailable');
  expect(node.launchd.calls.map((args) => args[0])).toEqual(['print']);
});

test('an orphan loaded label without its owned plist is not adopted', async () => {
  const node = await fixture();
  node.launchd.state.loaded = true;
  await expect(node.install()).rejects.toThrow('loaded-job-conflict');
  expect(node.launchd.calls.every((args) => args[0] === 'print')).toBe(true);
});

test('a foreign, writable or symlinked plist is preserved and refused', async () => {
  const node = await fixture();
  const plist = node.paths.updateUnit;
  if (!plist) throw new Error('Expected LaunchAgent path');
  await mkdir(path.dirname(plist), { recursive: true });
  await writeFile(plist, 'foreign configuration');
  await expect(node.install(false)).rejects.toThrow('file-conflict');
  expect(await readFile(plist, 'utf8')).toBe('foreign configuration');
  await rm(plist);
  const foreign = path.join(node.targetRoot, 'foreign.plist');
  await writeFile(foreign, 'unchanged');
  await symlink(foreign, plist);
  await expect(node.install(false)).rejects.toThrow('file-conflict');
  expect(await readFile(foreign, 'utf8')).toBe('unchanged');
  await rm(plist);
  await node.install(false);
  await chmod(plist, 0o666);
  await expect(node.install(false)).rejects.toThrow('file-conflict');
});

test('read status distinguishes projected files, inactive and an actual loaded job', async () => {
  const node = await fixture();
  const where = {
    targetRoot: node.targetRoot,
    platform: 'darwin',
    homeDirectory: node.homeDirectory,
  } satisfies Parameters<typeof readNodeUpdateScheduler>[0];
  expect((await readNodeUpdateScheduler(where)).status).toBe('missing');
  await node.install(false);
  expect((await readNodeUpdateScheduler(where)).status).toBe('projected');
  expect(
    (
      await readNodeUpdateScheduler({
        ...where,
        capture: node.launchd.controller.capture,
      })
    ).status,
  ).toBe('inactive');
  await node.install();
  expect(
    (
      await readNodeUpdateScheduler({
        ...where,
        capture: node.launchd.controller.capture,
      })
    ).status,
  ).toBe('scheduled');
  node.launchd.state.conflict = true;
  expect(
    (
      await readNodeUpdateScheduler({
        ...where,
        capture: node.launchd.controller.capture,
      })
    ).status,
  ).toBe('conflict');
});

test('nested launchd program and state cannot forge the scheduler identity', () => {
  const job = parseLaunchctlPrint(
    'gui/501/job = {\n\tpath = /owned.plist\n\tprogram = /owned/devkit\n\targuments = {\n\t\t/owned/devkit\n\t\tupdate\n\t\t--json\n\t}\n\tcoalition = {\n\t\tprogram = /foreign/devkit\n\t\tstate = running\n\t}\n}',
  );
  expect(job.program).toBe('/owned/devkit');
  expect(job.arguments).toEqual(['/owned/devkit', 'update', '--json']);
  expect(job.state).toBeNull();
});

test('Darwin installation declares scheduler ownership even without a resident binary', async () => {
  const node = await fixture();
  const receipt = await installHostApps({
    packageRoot: path.resolve(import.meta.dir, '../..'),
    platform: 'darwin',
    targetRoot: node.targetRoot,
    homeDirectory: node.homeDirectory,
    nodeId: 'fixture-auto-update',
    buildBinary: async (_source, destination) => {
      await writeFile(destination, '#!/bin/sh\nexit 0\n');
    },
  });
  expect(receipt.updateScheduler?.status).toBe('projected');
  expect(receipt.updateTimer).toBeNull();
  const [declaration] = (await readNodeUnitDeclarations(node.paths.stateRoot))
    .declarations;
  expect(declaration?.units).toEqual([
    {
      target: {
        kind: 'launchd',
        domain: 'gui',
        osUid: uid,
        label: NODE_UPDATE_LAUNCHD_LABEL,
      },
      role: 'surface-update',
    },
  ]);
});

test('failed candidate removes a new native job and restores absent surface files', async () => {
  const node = await fixture();
  await expect(
    installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      platform: 'darwin',
      targetRoot: node.targetRoot,
      homeDirectory: node.homeDirectory,
      nodeId: 'fixture-rollback',
      activateLaunchd: true,
      ensureBundle: node.ensureBundle,
      launchd: node.launchd.controller,
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
      verifyCatalog: async () => {},
      verifyCandidate: async () => {
        throw new Error('deliberate candidate failure');
      },
    }),
  ).rejects.toThrow('node-update-candidate-self-verification-failed');
  expect(node.launchd.state.loaded).toBe(false);
  expect(
    node.launchd.calls.some(
      (args) => args[0] === 'bootout' && args[1]?.endsWith(NODE_UPDATE_LAUNCHD_LABEL),
    ),
  ).toBe(true);
  expect(await Bun.file(node.paths.profileFile).exists()).toBe(false);
  expect(await Bun.file(node.paths.updateUnit ?? '').exists()).toBe(false);
  expect(
    (await readNodeUnitDeclarations(node.paths.stateRoot)).declarations,
  ).toHaveLength(0);
});

test('candidate failure with unavailable launchd still restores the surface snapshot', async () => {
  const node = await fixture();
  let unavailable = false;
  await expect(
    installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      platform: 'darwin',
      targetRoot: node.targetRoot,
      homeDirectory: node.homeDirectory,
      nodeId: 'fixture-rollback-unavailable',
      activateLaunchd: true,
      ensureBundle: node.ensureBundle,
      launchd: {
        run: node.launchd.controller.run,
        capture: async (command) =>
          unavailable && command.args[0] === 'print'
            ? { exitCode: 70, stdout: '', stderr: 'launchd unavailable' }
            : node.launchd.controller.capture(command),
      },
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
      verifyCatalog: async () => {},
      verifyCandidate: async () => {
        unavailable = true;
        throw new Error('deliberate candidate failure');
      },
    }),
  ).rejects.toThrow('resident-install-failed-and-recovery-failed');
  expect(node.launchd.state.loaded).toBe(true);
  expect(await Bun.file(node.paths.profileFile).exists()).toBe(false);
  expect(await Bun.file(node.paths.updateUnit ?? '').exists()).toBe(false);
  expect(await Bun.file(path.join(node.paths.libraryRoot, 'current')).exists()).toBe(
    false,
  );
  expect(
    (await readNodeUnitDeclarations(node.paths.stateRoot)).declarations,
  ).toHaveLength(0);
});

test('failed candidate preserves a previously loaded scheduler and previous surface', async () => {
  const node = await fixture();
  const install = () =>
    installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      platform: 'darwin',
      targetRoot: node.targetRoot,
      homeDirectory: node.homeDirectory,
      nodeId: 'fixture-rollback-existing',
      activateLaunchd: true,
      ensureBundle: node.ensureBundle,
      launchd: node.launchd.controller,
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
      verifyCatalog: async () => {},
      verifyCandidate: async () => ({
        version: packageMetadata.version,
        planeVersion: packageMetadata.version,
        resident: 'not-declared',
        inventory: { outcome: 'ok', errors: 0 },
      }),
    });
  await install();
  const before = await readFile(node.paths.profileFile);
  node.launchd.calls.splice(0);
  node.launchd.state.running = true;
  await expect(
    installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      platform: 'darwin',
      targetRoot: node.targetRoot,
      homeDirectory: node.homeDirectory,
      activateLaunchd: true,
      ensureBundle: node.ensureBundle,
      launchd: node.launchd.controller,
      verifyCatalog: async () => {},
      verifyCandidate: async () => {
        throw new Error('deliberate candidate failure');
      },
    }),
  ).rejects.toThrow('node-update-candidate-self-verification-failed');
  expect(node.launchd.state.loaded).toBe(true);
  expect(
    node.launchd.calls.some(
      (args) => args[0] === 'bootout' && args[1]?.endsWith(NODE_UPDATE_LAUNCHD_LABEL),
    ),
  ).toBe(false);
  expect(await readFile(node.paths.profileFile)).toEqual(before);
  expect(
    path.basename(await readlink(path.join(node.paths.libraryRoot, 'current'))),
  ).toBe(packageMetadata.version);
});

test('Linux keeps its bounded oneshot, cadence, randomized delay and the log rotation that follows it', () => {
  const units = renderNodeSurfaceUpdateUnits({ binRoot: '/usr/local/bin' });
  expect(units.service).toContain('ExecStart=/usr/local/bin/node-surface-update');
  /* A held or busy node is a state, not a failed run: the unit stays green and its steps run. */
  expect(units.service).toContain(
    `SuccessExitStatus=${nodeUpdateExitCode({ status: 'held' })} ${nodeUpdateExitCode({ status: 'busy' })}`,
  );
  expect(nodeUpdateExitCode({ status: 'held' })).toBe(3);
  expect(nodeUpdateExitCode({ status: 'busy' })).toBe(4);
  expect(units.service).toContain('TimeoutStartSec=5100');
  expect(units.service).toContain('TimeoutStopSec=1140');
  /* The rotation of owner logs follows every update run, and its failure is reported by itself, never as the update's. */
  expect(units.service).toContain('ExecStartPost=-/usr/local/bin/node-log-rotate');
  expect(units.service).toContain('ExecStartPost=-/usr/local/bin/node-dev-stand sweep');
  expect(units.service).toContain('ExecStartPost=-/usr/local/bin/node-abandoned-runs');
  expect(units.timer).toContain('OnUnitActiveSec=900s');
  expect(units.timer).toContain('RandomizedDelaySec=300');
});

test('bad args or a missing loaded-path proof are not accepted during activation', async () => {
  await expect(
    activateNodeUpdateLaunchAgent({
      uid: 501,
      plist: '/Users/example-user/Library/LaunchAgents/job.plist',
      binRoot: '/Users/example-user/.local/bin',
      launcher:
        '/Users/example-user/Library/Application Support/StitchDevKit/apps/launchers/node-update',
      onRollback: () => {},
      controller: {
        run: async () => {},
        capture: async () => ({
          exitCode: 0,
          stdout: 'state = running\nprogram = /Users/example-user/.local/bin/devkit\n',
          stderr: '',
        }),
      },
    }),
  ).rejects.toThrow('loaded-job-conflict');
});

test('Linux scheduling status requires both enabled and active; manager failures remain unavailable', async () => {
  const node = await fixture();
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: node.targetRoot });
  if (!paths.updateTimer) throw new Error('Expected systemd timer path');
  await mkdir(path.dirname(paths.updateTimer), { recursive: true });
  await writeFile(
    paths.updateTimer,
    renderNodeSurfaceUpdateUnits({ binRoot: paths.binRoot }).timer,
  );
  const where = { platform: 'linux', targetRoot: node.targetRoot } satisfies Parameters<
    typeof readNodeUpdateScheduler
  >[0];
  expect((await readNodeUpdateScheduler(where)).status).toBe('projected');
  const observed = async (enabled: string, active: string) =>
    readNodeUpdateScheduler({
      ...where,
      capture: async ({ args }) => ({
        exitCode: 0,
        stdout: args[0] === 'is-enabled' ? enabled : active,
        stderr: '',
      }),
    });
  expect((await observed('enabled', 'active')).status).toBe('scheduled');
  expect((await observed('enabled', 'inactive')).status).toBe('inactive');
  expect((await observed('masked', 'active')).status).toBe('inactive');
  expect((await observed('unexpected', 'unexpected')).status).toBe('unavailable');
});

/*
 * A launchd job loaded with the right arguments that launchd cannot start — its launch constraint
 * is bound to the binary that was replaced by a self-update — answers every slot with a failed
 * spawn. The scheduler is not `scheduled` then, and an install loads it again.
 */
const UNLAUNCHABLE = [
  `${NODE_UPDATE_LAUNCHD_LABEL} = {`,
  '\tactive count = 0',
  '\tpath = /placeholder.plist',
  '\tstate = not running',
  '\tjob state = spawn failed',
  '\tlast exit code = 78: EX_CONFIG',
  '\tproperties = needs LWCR update | managed LWCR | has LWCR',
  '}',
].join('\n');

test('launchd output of a job it cannot spawn is read as such, and a healthy job is not', () => {
  const failed = parseLaunchctlPrint(UNLAUNCHABLE);
  expect(failed.jobState).toBe('spawn failed');
  expect(failed.lastExitCode).toBe(78);
  expect(failed.lastExitCodeRaw).toBe('78: EX_CONFIG');
  expect(failed.properties).toContain('needs LWCR update');
  const healthy = parseLaunchctlPrint(
    `${NODE_UPDATE_LAUNCHD_LABEL} = {\n\tstate = not running\n\tproperties = managed LWCR | has LWCR\n}\n`,
  );
  expect(healthy.jobState).toBeNull();
  expect(healthy.properties).not.toContain('needs LWCR update');
});

test('a loaded job launchd cannot spawn is unlaunchable, and activating it loads it again', async () => {
  const node = await fixture();
  node.launchd.state.loaded = true;
  node.launchd.state.unlaunchable = true;
  const where = {
    uid,
    plist: node.paths.updateUnit ?? '',
    binRoot: node.paths.binRoot,
    launcher: node.paths.updateLauncher ?? '',
    bundleExecutable: node.paths.bundleExecutable,
    controller: node.launchd.controller,
  };
  expect(await readNodeUpdateLaunchAgent(where)).toBe('unlaunchable');

  await activateNodeUpdateLaunchAgent({ ...where, onRollback: () => {} });
  const verbs = node.launchd.calls.map((call) => call[0]);
  expect(verbs.indexOf('bootout')).toBeGreaterThan(-1);
  expect(verbs.indexOf('bootstrap')).toBeGreaterThan(verbs.indexOf('bootout'));
  expect(await readNodeUpdateLaunchAgent(where)).toBe('scheduled');
});

test('a running job is never unlaunchable, so activation does not boot out its own installer', async () => {
  const node = await fixture();
  node.launchd.state.loaded = true;
  node.launchd.state.unlaunchable = true;
  node.launchd.state.running = true;
  const where = {
    uid,
    plist: node.paths.updateUnit ?? '',
    binRoot: node.paths.binRoot,
    launcher: node.paths.updateLauncher ?? '',
    bundleExecutable: node.paths.bundleExecutable,
    controller: node.launchd.controller,
  };
  expect(await readNodeUpdateLaunchAgent(where)).toBe('scheduled');
  await activateNodeUpdateLaunchAgent({ ...where, onRollback: () => {} });
  expect(node.launchd.calls.map((call) => call[0])).not.toContain('bootout');
});

test('a healthy loaded job is left alone by activation', async () => {
  const node = await fixture();
  node.launchd.state.loaded = true;
  await activateNodeUpdateLaunchAgent({
    uid,
    plist: node.paths.updateUnit ?? '',
    binRoot: node.paths.binRoot,
    launcher: node.paths.updateLauncher ?? '',
    bundleExecutable: node.paths.bundleExecutable,
    controller: node.launchd.controller,
    onRollback: () => {},
  });
  expect(node.launchd.calls.map((call) => call[0])).not.toContain('bootout');
});

/*
 * The agent runs the signed bundle launcher over a launcher script that never changes,
 * so an update that replaces `devkit` leaves nothing for launchd to hold against it; an agent
 * registered an earlier way is moved by an install from a terminal, and is never booted out
 * by the job that is doing the update.
 */
test('the install writes a launcher with no version in it and a plist that wraps it in the signed bundle', async () => {
  const node = await fixture();
  expect((await node.install()).status).toBe('scheduled');
  const launcher = node.paths.updateLauncher ?? '';
  const bundleExecutable = node.paths.bundleExecutable ?? '';
  const text = await Bun.file(launcher).text();
  expect(text).toContain(`exec '${node.paths.binRoot}/devkit' update --json`);
  expect(text).not.toMatch(/\d+\.\d+\.\d+/);
  expect((await stat(launcher)).mode & 0o111).not.toBe(0);
  const plist = await Bun.file(node.paths.updateUnit ?? '').text();
  const escaped = (value: string) => value.replaceAll('&', '&amp;');
  expect(plist).toContain(`<string>${escaped(bundleExecutable)}</string>`);
  expect(plist).toContain(`<string>${escaped(launcher)}</string>`);
  expect(plist).toContain(
    `<key>StandardOutPath</key><string>${escaped(node.paths.updateLog ?? '')}`,
  );
  /* Installing again changes nothing and does not touch the loaded job. */
  const before = node.launchd.calls.length;
  await node.install();
  expect(node.launchd.calls.slice(before).map((call) => call[0])).not.toContain(
    'bootout',
  );
});

test('an agent registered an earlier way (direct or unwrapped shell) is migrated from a terminal and left alone by the job itself', async () => {
  const modes: ReadonlyArray<'direct' | 'shell'> = ['direct', 'shell'];
  for (const mode of modes) {
    const node = await fixture();
    await mkdir(path.dirname(node.paths.updateUnit ?? ''), { recursive: true });
    await writeFile(
      node.paths.updateUnit ?? '',
      renderNodeUpdateLaunchAgent({
        binRoot: node.paths.binRoot,
        homeDirectory: path.resolve(node.paths.binRoot, '../..'),
        ...(mode === 'shell'
          ? {
              launcher: {
                path: node.paths.updateLauncher ?? '',
                log: node.paths.updateLog ?? '',
              },
            }
          : {}),
      }),
    );
    node.launchd.state.loaded = true;
    node.launchd.state.previous = mode === 'shell' ? 'shell' : true;
    const where = {
      uid,
      plist: node.paths.updateUnit ?? '',
      binRoot: node.paths.binRoot,
      launcher: node.paths.updateLauncher ?? '',
      bundleExecutable: node.paths.bundleExecutable,
      controller: node.launchd.controller,
    };
    expect(await readNodeUpdateLaunchAgent(where)).toBe('previous');
    /* The job cannot boot itself out: it leaves the registration for a terminal. */
    await activateNodeUpdateLaunchAgent({
      ...where,
      onRollback: () => {},
      runningAsTheJob: true,
    });
    expect(node.launchd.calls.map((call) => call[0])).not.toContain('bootout');
    expect(await readNodeUpdateLaunchAgent(where)).toBe('previous');
    /* Even when an older updater stripped XPC_SERVICE_NAME, an ancestor PID match prevents self-bootout. */
    node.launchd.state.running = true;
    node.launchd.state.pid = 200;
    await activateNodeUpdateLaunchAgent({
      ...where,
      onRollback: () => {},
      runningAsTheJob: false,
      selfPid: 200,
      readParentPid: async () => 1,
    });
    expect(node.launchd.calls.map((call) => call[0])).not.toContain('bootout');
    const parents = new Map<number, number>([
      [400, 300],
      [300, 200],
      [200, 1],
    ]);
    await activateNodeUpdateLaunchAgent({
      ...where,
      onRollback: () => {},
      runningAsTheJob: false,
      selfPid: 400,
      readParentPid: async (pid) => parents.get(pid) ?? null,
    });
    expect(node.launchd.calls.map((call) => call[0])).not.toContain('bootout');
    expect(await readNodeUpdateLaunchAgent(where)).toBe('previous');
    /* An unrelated running PID does not block migration from a terminal. */
    node.launchd.state.pid = 999;
    await activateNodeUpdateLaunchAgent({
      ...where,
      onRollback: () => {},
      runningAsTheJob: false,
      selfPid: 400,
      readParentPid: async (pid) => parents.get(pid) ?? null,
    });
    expect(node.launchd.calls.map((call) => call[0])).toContain('bootout');
    expect(await readNodeUpdateLaunchAgent(where)).toBe('scheduled');
    /* Reset back to previous and verify terminal install replaces files and loads the job again. */
    node.launchd.state.previous = mode === 'shell' ? 'shell' : true;
    node.launchd.state.running = false;
    node.launchd.state.pid = null;
    node.launchd.calls.splice(0);
    expect((await node.install()).status).toBe('scheduled');
    const verbs = node.launchd.calls.map((call) => call[0]);
    expect(verbs).toContain('bootout');
    expect(await readNodeUpdateLaunchAgent(where)).toBe('scheduled');
  }
});

test('a job launchd cannot start is named with launchd’s reason and the file its output goes to', async () => {
  const node = await fixture();
  await node.install();
  node.launchd.state.unlaunchable = true;
  const status = await readNodeUpdateScheduler({
    platform: 'darwin',
    targetRoot: node.targetRoot,
    homeDirectory: node.homeDirectory,
    capture: node.launchd.controller.capture,
  });
  expect(status).toMatchObject({ status: 'unlaunchable' });
  expect(status.detail).toContain('launch-agent-not-running');
  expect(status.detail).toContain('job state spawn failed');
  expect(status.detail).toContain('last exit code 78: EX_CONFIG');
  expect(status.detail).toContain('launch constraint (LWCR) held');
  expect(status.detail).toContain(node.paths.updateLog ?? 'missing');
});

test('activateNodeUpdateLaunchAgent waits for bootout release and retries transient Bootstrap failed: 5', async () => {
  const node = await fixture();
  node.launchd.state.loaded = true;
  node.launchd.state.previous = 'shell';
  node.launchd.state.releasePollsBeforeGone = 2;
  node.launchd.state.transientBootstrapFailures = 1;
  const where = {
    uid,
    plist: node.paths.updateUnit ?? '',
    binRoot: node.paths.binRoot,
    launcher: node.paths.updateLauncher ?? '',
    bundleExecutable: node.paths.bundleExecutable,
    controller: node.launchd.controller,
  };
  const outcome = await activateNodeUpdateLaunchAgent({
    ...where,
    onRollback: () => {},
  });
  expect(outcome).toBe('scheduled');
  expect(node.launchd.calls.filter((args) => args[0] === 'bootout')).toHaveLength(1);
  expect(node.launchd.calls.filter((args) => args[0] === 'bootstrap')).toHaveLength(2);
  expect(await readNodeUpdateLaunchAgent(where)).toBe('scheduled');

  // Negative control: a fresh install (no prior loaded job) does not retry Bootstrap failed: 5.
  const fresh = await fixture();
  fresh.launchd.state.bootstrapExit = 5;
  fresh.launchd.state.bootstrapStderr = 'Bootstrap failed: 5: Input/output error';
  await expect(fresh.install()).rejects.toThrow('node-update-scheduler-bootstrap-failed');
  expect(fresh.launchd.calls.filter((args) => args[0] === 'bootstrap')).toHaveLength(1);
});

test('skipped self-bootout during previous-agent update reports conflict rather than scheduled', async () => {
  const node = await fixture();
  await mkdir(path.dirname(node.paths.updateUnit ?? ''), { recursive: true });
  await writeFile(
    node.paths.updateUnit ?? '',
    renderNodeUpdateLaunchAgent({
      binRoot: node.paths.binRoot,
      homeDirectory: path.resolve(node.paths.binRoot, '../..'),
      launcher: {
        path: node.paths.updateLauncher ?? '',
        log: node.paths.updateLog ?? '',
      },
    }),
  );
  node.launchd.state.loaded = true;
  node.launchd.state.previous = 'shell';
  const prepared = await prepareNodeUpdateLaunchAgent({
    paths: node.paths,
    uid,
    activate: true,
    controller: node.launchd.controller,
    onRollback: () => {},
    runningAsTheJob: true,
  });
  const receipt = await prepared.activate();
  expect(receipt.status).toBe('conflict');
  expect(receipt.detail).toContain('could not boot itself out');
  expect(node.launchd.calls.map((args) => args[0])).not.toContain('bootout');
});

test('rollback after terminal migration from a previous plist restores the file and re-bootstraps the previous job', async () => {
  const node = await fixture();
  const plistPath = node.paths.updateUnit ?? '';
  const previousPlist = renderNodeUpdateLaunchAgent({
    binRoot: node.paths.binRoot,
    homeDirectory: path.resolve(node.paths.binRoot, '../..'),
    launcher: {
      path: node.paths.updateLauncher ?? '',
      log: node.paths.updateLog ?? '',
    },
  });
  await mkdir(path.dirname(plistPath), { recursive: true });
  await writeFile(plistPath, previousPlist);
  node.launchd.state.loaded = true;
  node.launchd.state.previous = 'shell';
  node.launchd.state.readPlistOnBootstrap = true;

  await expect(
    installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      platform: 'darwin',
      targetRoot: node.targetRoot,
      homeDirectory: node.homeDirectory,
      nodeId: 'fixture-rollback-previous',
      activateLaunchd: true,
      ensureBundle: node.ensureBundle,
      launchd: node.launchd.controller,
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
      verifyCatalog: async () => {},
      verifyCandidate: async () => {
        throw new Error('deliberate candidate failure after migration');
      },
    }),
  ).rejects.toThrow('node-update-candidate-self-verification-failed');

  expect(await readFile(plistPath, 'utf8')).toBe(previousPlist);
  expect(node.launchd.state.loaded).toBe(true);
  expect(
    await readNodeUpdateLaunchAgent({
      uid,
      plist: plistPath,
      binRoot: node.paths.binRoot,
      launcher: node.paths.updateLauncher ?? '',
      bundleExecutable: node.paths.bundleExecutable,
      controller: node.launchd.controller,
    }),
  ).toBe('previous');
  const verbs = node.launchd.calls.map((args) => args[0]);
  expect(verbs.filter((verb) => verb === 'bootout')).toHaveLength(2);
  expect(verbs.filter((verb) => verb === 'bootstrap')).toHaveLength(2);
});

test('migrating an unattributed bundle-wrapped plist reloads launchd via bootout + bootstrap from a terminal and defers self-bootout when running as the job', async () => {
  const node = await fixture();
  const plistPath = node.paths.updateUnit ?? '';
  const unattributedBundlePlist = renderNodeUpdateLaunchAgent({
    binRoot: node.paths.binRoot,
    homeDirectory: path.resolve(node.paths.binRoot, '../..'),
    launcher: {
      path: node.paths.updateLauncher ?? '',
      log: node.paths.updateLog ?? '',
      bundleExecutable: node.paths.bundleExecutable,
      associatedBundleIdentifiers: null,
    },
  });
  expect(unattributedBundlePlist).not.toContain('AssociatedBundleIdentifiers');
  await mkdir(path.dirname(plistPath), { recursive: true });
  await writeFile(plistPath, unattributedBundlePlist);
  node.launchd.state.loaded = true;

  // Read-only scheduler check flags the missing AssociatedBundleIdentifiers cleanly.
  const beforeStatus = await readNodeUpdateScheduler({
    platform: 'darwin',
    targetRoot: node.targetRoot,
    homeDirectory: node.homeDirectory,
    capture: node.launchd.controller.capture,
  });
  expect(beforeStatus.status).toBe('conflict');
  expect(beforeStatus.detail).toContain('AssociatedBundleIdentifiers');

  // Running as the job itself writes the updated plist but defers bootout without killing itself.
  const selfPrepared = await prepareNodeUpdateLaunchAgent({
    paths: node.paths,
    uid,
    activate: true,
    controller: node.launchd.controller,
    onRollback: () => {},
    runningAsTheJob: true,
  });
  const selfOutcome = await selfPrepared.activate();
  expect(selfOutcome.status).toBe('conflict');
  expect(selfOutcome.detail).toContain('could not boot itself out');
  expect(node.launchd.calls.map((args) => args[0])).not.toContain('bootout');

  // Restore unattributed plist and run terminal convergence: rewrites plist AND reloads via bootout + bootstrap.
  await writeFile(plistPath, unattributedBundlePlist);
  node.launchd.calls.splice(0);
  const terminalResult = await node.install();
  expect(terminalResult.status).toBe('scheduled');
  expect(await readFile(plistPath, 'utf8')).toContain(
    '<key>AssociatedBundleIdentifiers</key><array>\n<string>com.stitchdevkit.agent</string>\n</array>',
  );
  const verbs = node.launchd.calls.map((args) => args[0]);
  expect(verbs).toContain('bootout');
  expect(verbs).toContain('bootstrap');

  // Re-running install when plist already matches performs no bootout/bootstrap.
  node.launchd.calls.splice(0);
  expect((await node.install()).status).toBe('scheduled');
  expect(node.launchd.calls.every((args) => args[0] === 'print')).toBe(true);
});
