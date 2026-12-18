import { expect, test } from 'bun:test';
import {
  chmod,
  chown,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { DevStandLifecycle } from '../src/dev-stand/lifecycle-contract.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import { parkDevStand, sweepIdleDevStands } from '../src/node/dev-stands/park-wake.ts';
import { readDevStandParkingPolicy } from '../src/node/dev-stands/parking-policy.ts';
import {
  discoverNodeDevStands,
  mutateDevStandsState,
  readDevStandsState,
} from '../src/node/dev-stands/policy-store.ts';
import { thawParkedStand } from '../src/node/dev-stands/thaw.ts';
import { processesInTree } from '../src/node/dev-stands/tree-processes.ts';
import {
  runDeclaredWakeCommand,
  wakeCommandArgv,
} from '../src/node/dev-stands/wake-command.ts';
import { lookupPosixPasswd } from '../src/system/os-identity.ts';
import { NO_PROCESSES } from './fixtures/no-processes.ts';

/*
 * A node parks the checkouts its policy names as stands without roles: a dependency install a
 * migration ran into a project nobody works in is removed once the project has been idle, and
 * never while a process works in its tree. A parked stand is thawed by its own wake install before
 * `devkit dev up` starts its roles, as the tree's owner.
 */

const tempRoot = temporaryRoots();
const HOUR_MS = 3_600_000;

/** A Git checkout of a package, with installed dependencies and sources last changed long ago. */
async function checkout(
  directory: string,
  options: { worktree?: boolean; project?: string; installedNow?: boolean } = {},
): Promise<void> {
  await mkdir(path.join(directory, 'src'), { recursive: true });
  await mkdir(path.join(directory, 'node_modules/pkg'), { recursive: true });
  if (options.worktree)
    await writeFile(
      path.join(directory, '.git'),
      'gitdir: /elsewhere/.git/worktrees/x\n',
    );
  else await mkdir(path.join(directory, '.git'), { recursive: true });
  await writeFile(path.join(directory, 'package.json'), '{"name":"example"}\n');
  await writeFile(path.join(directory, 'bun.lock'), '{}\n');
  await writeFile(path.join(directory, 'src/index.ts'), 'export const ok = true;\n');
  await writeFile(path.join(directory, 'node_modules/pkg/index.js'), 'payload\n');
  if (options.project)
    await writeFile(
      path.join(directory, '.passport.json'),
      `${JSON.stringify({ identity: { repositoryId: `example-org/${options.project}`, project: options.project } })}\n`,
    );
  const old = new Date(Date.now() - 48 * HOUR_MS);
  for (const file of [
    'package.json',
    'bun.lock',
    'src/index.ts',
    ...(options.installedNow ? [] : ['node_modules']),
  ])
    await utimes(path.join(directory, file), old, old);
}

/** A process table the test writes: each process's working directory, executable and unit. */
async function processTable(
  root: string,
  processes: Record<string, { cwd: string; exe?: string; cgroup: string; comm: string }>,
): Promise<string> {
  const proc = path.join(root, 'proc');
  for (const [pid, entry] of Object.entries(processes)) {
    await mkdir(path.join(proc, pid), { recursive: true });
    await symlink(entry.cwd, path.join(proc, pid, 'cwd'));
    if (entry.exe) await symlink(entry.exe, path.join(proc, pid, 'exe'));
    await writeFile(path.join(proc, pid, 'cgroup'), `${entry.cgroup}\n`);
    await writeFile(path.join(proc, pid, 'comm'), `${entry.comm}\n`);
  }
  await mkdir(path.join(proc, 'self'), { recursive: true });
  return proc;
}

async function nodeFixture(input: {
  parking: Record<string, unknown>;
  stands?: { id: string; root: string; lifecycle?: DevStandLifecycle }[];
}) {
  const root = await tempRoot('dev-stands-checkouts-');
  const etc = path.join(root, 'etc');
  const stateRoot = path.join(root, 'state');
  const unitDir = path.join(root, 'units');
  for (const directory of [etc, stateRoot, unitDir])
    await mkdir(directory, { recursive: true });
  const profileFile = path.join(etc, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({ schema: 'host-apps-profile/v1', mode: 'systemd', nodeId: 'test-dev-node', environment: 'development', stateRoot })}\n`,
  );
  await writeFile(
    path.join(etc, 'dev-stand-parking.json'),
    `${JSON.stringify({ schema: 'dev-stand-parking/v1', ...input.parking })}\n`,
  );
  for (const stand of input.stands ?? [])
    await writeFile(
      path.join(unitDir, `${stand.id}-web-dev.service`),
      ownedByStand(
        [
          '[Unit]',
          `Description=${stand.id}`,
          '[Service]',
          'ExecStart=/usr/bin/bun run.ts',
          '',
        ],
        stand.id,
        'web',
        stand.root,
        stand.lifecycle,
      ).contents,
    );
  return { root, etc, profileFile, stateRoot, unitDir };
}

test('the checkouts under the declared roots are found once each, as stands without roles', async () => {
  const fixture = await nodeFixture({ parking: {} });
  const projects = path.join(fixture.root, 'projects');
  await checkout(path.join(projects, 'alpha'));
  await checkout(path.join(projects, 'beta/beta'), { worktree: true });
  await checkout(path.join(projects, 'gamma'));
  await mkdir(path.join(projects, 'gamma/packages/inner/.git'), { recursive: true });
  await writeFile(path.join(projects, 'gamma/packages/inner/package.json'), '{}\n');
  await checkout(path.join(projects, 'too/deep/below'));
  await checkout(path.join(projects, '.hidden/delta'));
  await checkout(path.join(projects, 'stand-root'));
  await checkout(path.join(projects, 'web'));
  await mkdir(path.join(projects, 'no-manifest/.git'), { recursive: true });
  await symlink(path.join(projects, 'alpha'), path.join(projects, 'alpha-link'));
  await writeFile(
    path.join(fixture.etc, 'dev-stand-parking.json'),
    `${JSON.stringify({ schema: 'dev-stand-parking/v1', checkouts: { roots: [projects, path.join(fixture.root, 'absent')] } })}\n`,
  );
  await writeFile(
    path.join(fixture.unitDir, 'web-web-dev.service'),
    ownedByStand(
      ['[Unit]', '[Service]', 'ExecStart=/usr/bin/bun run.ts', ''],
      'web',
      'web',
      path.join(projects, 'stand-root'),
    ).contents,
  );
  const config = await discoverNodeDevStands(fixture.profileFile, {
    systemdUnitDir: fixture.unitDir,
  });
  const checkouts = config.stands.filter((stand) => stand.roles.length === 0);
  expect(
    checkouts.map((stand) => [
      stand.id,
      path.relative(projects, stand.projectRoot),
      stand.recoverablePaths,
      stand.activity?.idleAfterSeconds,
    ]),
  ).toEqual([
    ['alpha', 'alpha', ['node_modules'], 43_200],
    ['beta', 'beta/beta', ['node_modules'], 43_200],
    ['gamma', 'gamma', ['node_modules'], 43_200],
    /* A checkout named as a stand already is, kept apart by its path's digest. */
    [expect.stringMatching(/^web-[0-9a-f]{8}$/), 'web', ['node_modules'], 43_200],
  ]);
  /* The stand keeps its own root: its checkout is not a second, roleless stand. */
  expect(
    config.stands.filter((stand) => stand.roles.length > 0).map((s) => s.id),
  ).toEqual(['web']);
});

test('the checkouts policy keeps its defaults, refuses a path parking may not remove and an unknown field', async () => {
  const fixture = await nodeFixture({
    parking: { checkouts: { roots: ['/srv/projects'] } },
  });
  expect((await readDevStandParkingPolicy(fixture.etc))?.checkouts).toEqual({
    roots: ['/srv/projects'],
    idleAfterSeconds: 43_200,
    recoverablePaths: ['node_modules'],
  });
  for (const checkouts of [
    { roots: ['/srv/projects'], recoverablePaths: ['src'] },
    { roots: ['relative/projects'] },
    { roots: [] },
    { roots: ['/srv/projects'], depth: 3 },
  ]) {
    await writeFile(
      path.join(fixture.etc, 'dev-stand-parking.json'),
      `${JSON.stringify({ schema: 'dev-stand-parking/v1', checkouts })}\n`,
    );
    await expect(readDevStandParkingPolicy(fixture.etc)).rejects.toMatchObject({
      code: 'policy-unreadable',
    });
  }
});

test('an idle checkout is parked; a changed, a just installed, a permanent one and one a unit runs from are not', async () => {
  const fixture = await nodeFixture({ parking: {} });
  const projects = path.join(fixture.root, 'projects');
  await checkout(path.join(projects, 'idle'));
  await checkout(path.join(projects, 'busy'));
  await checkout(path.join(projects, 'installed'), { installedNow: true });
  await checkout(path.join(projects, 'infra'), { project: 'infra-project' });
  await checkout(path.join(projects, 'observed'));
  /* A timer's job DevKit did not install runs from this checkout between two sweeps. */
  await writeFile(
    path.join(fixture.unitDir, 'observation.service'),
    `[Service]\nType=oneshot\nWorkingDirectory=${path.join(projects, 'observed')}\nExecStart=/usr/bin/env bun run observe\n`,
  );
  await writeFile(
    path.join(projects, 'busy/src/index.ts'),
    'export const changed = true;\n',
  );
  await writeFile(
    path.join(fixture.etc, 'dev-stand-parking.json'),
    `${JSON.stringify({
      schema: 'dev-stand-parking/v1',
      autoPark: { enabled: true, defaultIdleAfterSeconds: 60 },
      permanentServices: { projects: ['infra-project'], units: [] },
      checkouts: { roots: [projects], idleAfterSeconds: 7_200 },
    })}\n`,
  );
  const swept = await sweepIdleDevStands({
    profileFile: fixture.profileFile,
    systemdUnitDir: fixture.unitDir,
    stateRoot: fixture.stateRoot,
    procRoot: NO_PROCESSES,
  });
  expect(swept.actions.map((entry) => [entry.standId, entry.action])).toEqual([
    ['busy', 'hot'],
    ['idle', 'parked'],
    ['infra', 'skipped-permanent'],
    ['installed', 'hot'],
  ]);
  expect(await readdir(path.join(projects, 'idle'))).not.toContain('node_modules');
  expect((await readdir(path.join(projects, 'idle'))).sort()).toEqual(
    ['.git', 'bun.lock', 'package.json', 'src'].sort(),
  );
  for (const kept of ['busy', 'infra', 'installed', 'observed'])
    expect(await readdir(path.join(projects, kept))).toContain('node_modules');

  /* Parked once, it is cold, and the next sweep leaves it so. */
  const again = await sweepIdleDevStands({
    profileFile: fixture.profileFile,
    systemdUnitDir: fixture.unitDir,
    stateRoot: fixture.stateRoot,
    procRoot: NO_PROCESSES,
  });
  expect(again.actions.find((entry) => entry.standId === 'idle')?.action).toBe(
    'already-cold',
  );
});

test('a process working in a checkout, or running a program from it, holds its park', async () => {
  const fixture = await nodeFixture({ parking: {} });
  const projects = path.join(fixture.root, 'projects');
  const tree = path.join(projects, 'held');
  await checkout(tree);
  await writeFile(
    path.join(fixture.etc, 'dev-stand-parking.json'),
    `${JSON.stringify({ schema: 'dev-stand-parking/v1', checkouts: { roots: [projects], idleAfterSeconds: 60 } })}\n`,
  );
  const park = (procRoot: string) =>
    parkDevStand({
      standId: 'held',
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      stateRoot: fixture.stateRoot,
      procRoot,
    });
  const shell = await processTable(path.join(fixture.root, 'shell'), {
    '4242': {
      cwd: path.join(tree, 'src'),
      cgroup: '0::/user.slice/session-4.scope',
      comm: 'zsh',
    },
  });
  await expect(park(shell)).rejects.toMatchObject({
    code: 'stand-active-run',
    message: expect.stringContaining('zsh (pid 4242)'),
  });
  const program = await processTable(path.join(fixture.root, 'program'), {
    '4343': {
      cwd: '/',
      exe: path.join(tree, 'node_modules/pkg/server'),
      cgroup: '0::/system.slice/other.service',
      comm: 'server',
    },
  });
  await expect(park(program)).rejects.toMatchObject({ code: 'stand-active-run' });
  expect(await readdir(tree)).toContain('node_modules');
  expect((await park(NO_PROCESSES)).removedPaths).toEqual(['node_modules']);
  expect(await readdir(tree)).not.toContain('node_modules');
});

testRequiring(missingFrom(needs.linux(), needs.root()))(
  "a process in a checkout holds its park on the machine's own process table",
  async () => {
    const fixture = await nodeFixture({ parking: {} });
    const projects = path.join(fixture.root, 'projects');
    const tree = path.join(projects, 'held');
    await checkout(tree);
    await writeFile(
      path.join(fixture.etc, 'dev-stand-parking.json'),
      `${JSON.stringify({ schema: 'dev-stand-parking/v1', checkouts: { roots: [projects], idleAfterSeconds: 60 } })}\n`,
    );
    const park = () =>
      parkDevStand({
        standId: 'held',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        stateRoot: fixture.stateRoot,
      });
    const worker = spawnUnderTest(['sleep', '300'], { cwd: path.join(tree, 'src') });
    try {
      await until(async () =>
        (await processesInTree({ root: tree })).some((entry) => entry.pid === worker.pid),
      );
      await expect(park()).rejects.toMatchObject({
        code: 'stand-active-run',
        message: expect.stringContaining(`sleep (pid ${worker.pid})`),
      });
      expect(await readdir(tree)).toContain('node_modules');
    } finally {
      await stopProcessGroup(worker);
    }
    expect((await park()).removedPaths).toEqual(['node_modules']);
  },
);

test("the processes of a stand's own roles do not hold its park; every other process in its tree does", async () => {
  const root = await tempRoot('tree-processes-');
  const tree = path.join(root, 'stand');
  await mkdir(tree, { recursive: true });
  const proc = await processTable(root, {
    '101': { cwd: tree, cgroup: '0::/system.slice/demo-web-dev.service', comm: 'bun' },
    '102': {
      cwd: path.join(tree, 'src'),
      cgroup: '0::/user.slice/user-1000.slice/session-4.scope',
      comm: 'zsh',
    },
    '103': {
      cwd: path.join(root, 'elsewhere'),
      cgroup: '0::/system.slice/other.service',
      comm: 'node',
    },
    '104': {
      cwd: `${tree}-sibling`,
      cgroup: '0::/system.slice/other.service',
      comm: 'node',
    },
    /* This process, a park started from a shell in the tree: it does not hold its own park. */
    [String(process.pid)]: {
      cwd: tree,
      cgroup: '0::/user.slice/session-4.scope',
      comm: 'devkit',
    },
    '105': {
      cwd: '/',
      exe: path.join(tree, 'bin/tool'),
      cgroup: '0::/system.slice/other.service',
      comm: 'tool',
    },
  });
  expect(
    await processesInTree({
      root: tree,
      procRoot: proc,
      excludedUnits: new Set(['demo-web-dev.service']),
    }),
  ).toEqual([
    { pid: 102, command: 'zsh' },
    { pid: 105, command: 'tool' },
  ]);
  expect(await processesInTree({ root: tree, procRoot: proc })).toEqual([
    { pid: 101, command: 'bun' },
    { pid: 102, command: 'zsh' },
    { pid: 105, command: 'tool' },
  ]);
  await expect(
    processesInTree({ root: tree, procRoot: path.join(root, 'no-proc') }),
  ).rejects.toMatchObject({ code: 'activity-unavailable' });
});

testRequiring(missingFrom(needs.linux(), needs.root(), needs.command('runuser')))(
  "a wake started as root installs as the tree's owner, in the owner's home",
  async () => {
    const root = await tempRoot.under('/tmp', 'devkit-wake-owner-');
    await chmod(root, 0o755);
    const tree = path.join(root, 'tree');
    await mkdir(tree);
    await chown(tree, 65534, 65534);
    await runDeclaredWakeCommand({
      label: 'install',
      argv: [
        'sh',
        '-c',
        'mkdir node_modules && id -u > node_modules/marker && echo "$HOME" >> node_modules/marker',
      ],
      cwd: tree,
      timeoutMs: 60_000,
    });
    expect((await stat(path.join(tree, 'node_modules'))).uid).toBe(65534);
    expect(await readFile(path.join(tree, 'node_modules/marker'), 'utf8')).toBe(
      `65534\n${(await lookupPosixPasswd(65534)).home}\n`,
    );
  },
);

test('root runs a wake command as the owner of the tree, with that account home; anyone else runs it as itself', async () => {
  const argv = ['bun', 'install', '--frozen-lockfile'];
  const host = {
    ownerOf: async () => 1000,
    accountOf: async (uid: number) => ({
      name: `account-${uid}`,
      home: `/home/account-${uid}`,
    }),
  };
  const asRoot = {
    ...host,
    uid: 0,
    callerHome: '/root',
    path: '/root/.bun/bin:/usr/local/bin:/root:/usr/bin',
  };
  expect(await wakeCommandArgv({ argv, cwd: '/srv/tree' }, asRoot)).toEqual([
    'runuser',
    '-u',
    'account-1000',
    '--',
    'env',
    ...[
      'BUN_INSTALL',
      'BUN_INSTALL_CACHE_DIR',
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_RUNTIME_DIR',
      'TMPDIR',
    ].flatMap((name) => ['-u', name]),
    'HOME=/home/account-1000',
    'USER=account-1000',
    'LOGNAME=account-1000',
    'PATH=/usr/local/bin:/usr/bin',
    ...argv,
  ]);
  expect(
    await wakeCommandArgv(
      { argv, cwd: '/srv/tree' },
      { ...host, uid: 0, ownerOf: async () => 0 },
    ),
  ).toEqual(argv);
  expect(
    await wakeCommandArgv({ argv, cwd: '/srv/tree' }, { ...host, uid: 1000 }),
  ).toEqual(argv);
});

test('a parked stand is thawed by its own wake install before its roles start, and a thawed one is left alone', async () => {
  const projects = await tempRoot('dev-stands-thaw-');
  const standRoot = path.join(projects, 'demo');
  await checkout(standRoot);
  await rm(path.join(standRoot, 'node_modules'), { recursive: true });
  const fixture = await nodeFixture({
    parking: {},
    stands: [
      {
        id: 'demo',
        root: standRoot,
        lifecycle: {
          wake: {
            lockfile: 'bun.lock',
            install: [
              'sh',
              '-c',
              'mkdir node_modules && echo installed > node_modules/marker',
            ],
            build: ['sh', '-c', 'echo built > node_modules/built'],
            requiredDiskBytes: 0,
            requiredMemoryBytes: 0,
            commandTimeoutMs: 60_000,
            readinessUrls: [],
            externalUrls: [],
            probeTimeoutMs: 15_000,
            probeIntervalMs: 150,
          },
        },
      },
    ],
  });
  const thaw = (cwd: string, platform: NodeJS.Platform = 'linux') =>
    thawParkedStand({
      cwd,
      platform,
      policyDir: fixture.etc,
      systemdUnitDir: fixture.unitDir,
    });
  /* A tree that never had its dependencies is not a parked one: `up` is left to say so. */
  expect(await thaw(path.join(standRoot, 'src'))).toBeNull();
  const record = (lastWakeAt: string | null) =>
    mutateDevStandsState(fixture.stateRoot, (state) => {
      state.stands.demo = {
        state: 'cold',
        since: '2026-12-18T07:00:00.000Z',
        pin: null,
        extendedUntil: null,
        lastPark: {
          at: '2026-12-18T07:00:00.000Z',
          dfBeforeFreeBytes: 0,
          dfAfterFreeBytes: 0,
          freedBytes: 0,
          removedDirectoryBytes: 0,
        },
        lastWake: lastWakeAt === null ? null : { at: lastWakeAt, verifiedUrls: [] },
      };
    });
  await record('2026-12-18T08:00:00.000Z');
  expect(await thaw(path.join(standRoot, 'src'))).toBeNull();
  await record(null);
  expect(await thaw(path.join(standRoot, 'src'), 'darwin')).toBeNull();
  expect(await thaw(projects)).toBeNull();
  expect(await thaw(path.join(standRoot, 'src'))).toEqual({
    standId: 'demo',
    commands: [
      'sh -c mkdir node_modules && echo installed > node_modules/marker',
      'sh -c echo built > node_modules/built',
    ],
  });
  expect((await readdir(path.join(standRoot, 'node_modules'))).sort()).toEqual([
    'built',
    'marker',
  ]);
  /* Woken now: the next sweep counts its idle time from here, not from its old sources. */
  const woken = (await readDevStandsState(fixture.stateRoot)).stands.demo;
  expect(woken?.state).toBe('hot');
  expect(Date.parse(woken?.lastWake?.at ?? '')).toBeGreaterThan(
    Date.parse(woken?.lastPark?.at ?? ''),
  );
  expect(await thaw(path.join(standRoot, 'src'))).toBeNull();
  expect(await thaw(standRoot)).toBeNull();
});
