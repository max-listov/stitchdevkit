import { expect } from 'bun:test';
import { chmod, readFile, readlink, realpath, rm } from 'node:fs/promises';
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
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runFiniteCommand } from '../../src/command.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { type DevStandDeclaration, defineDevStand } from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { statusDevStand } from '../src/dev-stand/observe.ts';
import { applyDevStand } from '../src/dev-stand/reconcile.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { systemdDurationUsec } from '../src/host-apps/systemd-observation.ts';
import { startStandRoles } from '../src/node/dev-stands/role-control.ts';
import { createSystemdStandControl } from '../src/node/memory/systemd-stand-control.ts';
import { sliceCgroupPath } from '../src/run/envelope.ts';
import { createSystemdRuntimeAdapter } from '../src/runtime/driver/systemd-driver.ts';
import {
  monotonicOf,
  PROBE_ACCOUNT,
  unitProperty,
} from './fixtures/real-systemd-release.ts';

/*
 * A DEV stand on the host's real systemd: the units `devkit dev` renders and starts, in the slice
 * they declare, running as an account without root, and brought back by the memory-pause control
 * after systemd gave up on them. The units, the slice and the repository carry `devkit-probe-`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

const STAYS_UP = 'setInterval(() => {}, 1 << 30);\n';

const READY_AFTER_MS = 1_500;

/**
 * The program of the role that says it is ready: an application bound through the package's
 * `bindReleasedApplication`, outside any release (a stand sets no release identity), calling
 * `ready()` this long after it started. Bundled by Bun into one file of the stand, so the stand's
 * account reads nothing of the checkout.
 */
async function buildReadyProgram(repo: string, ms: number): Promise<void> {
  const source = path.join(await roots('dev-stand-ready-'), 'ready.ts');
  await writeFileExactMode(
    source,
    `import { bindReleasedApplication } from ${JSON.stringify(path.join(import.meta.dir, '../src/runtime.ts'))};
const application = bindReleasedApplication(
  { id: 'probe', getSnapshot() { throw new Error('a stand publishes no state'); }, subscribe: () => () => {} },
  { onError() {} },
);
await new Promise((resolve) => setTimeout(resolve, ${ms}));
await application.ready();
console.log('ready in mode ' + application.mode);
${STAYS_UP}`,
    { mode: 0o644 },
  );
  await requireProcess(
    ['bun', 'build', source, '--target=bun', '--outfile', path.join(repo, 'ready.js')],
    repo,
    { timeoutMs: 120_000 },
  );
  await chmod(path.join(repo, 'ready.js'), 0o644);
}

interface ProbeStand {
  repo: string;
  declaration: DevStandDeclaration;
  driver: ReturnType<typeof createDefaultDevStandHostDriver>;
  bunPath: string;
  unitOf(role: string): string;
}

async function probeStand(
  options: { includeReady?: boolean; flakyRoles?: readonly string[] } = {},
): Promise<ProbeStand> {
  const flakyRoles = options.flakyRoles ?? ['flaky'];
  /*
   * `nobody` runs in the repository, which the run-private 0700 scratch would refuse it. A stand's
   * units have no `PrivateTmp`, so a recorded root under `/tmp` is the one they see.
   */
  const repo = await roots.shortRoot('devkit-probe-stand-');
  await chmod(repo, 0o755);
  const programs: Record<string, string> = {
    'api.js': STAYS_UP,
    'web.js': STAYS_UP,
  };
  if (options.includeReady) await buildReadyProgram(repo, READY_AFTER_MS);
  else programs['ready.js'] = STAYS_UP;
  /* The role runs as a package script, the way a stand usually runs: the application is a child. */
  programs['package.json'] = JSON.stringify({
    name: 'probe-stand',
    private: true,
    scripts: { ready: 'bun ready.js' },
  });
  for (const [file, source] of Object.entries(programs))
    await writeFileExactMode(path.join(repo, file), source, { mode: 0o644 });
  const id = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
  const declaration = defineDevStand({
    id,
    slice: `${id}.slice`,
    roles: [
      {
        id: 'api',
        command: { executable: 'bun', args: ['api.js'] },
        memoryPause: { mode: 'pausable', reason: 'probe api' },
      },
      {
        id: 'web',
        command: { executable: 'bun', args: ['web.js'] },
        dependsOn: ['api'],
        memoryPause: { mode: 'pausable', reason: 'probe web' },
      },
      {
        id: 'ready',
        command: { executable: 'bun', args: ['run', 'ready'] },
        handshake: { timeoutMs: 20_000 },
        memoryPause: { mode: 'pausable', reason: 'probe ready' },
      },
      ...flakyRoles.map(
        (roleId): Parameters<typeof defineDevStand>[0]['roles'][number] => ({
          id: roleId,
          /* Fails immediately with exit 1 while `ready-<role>` is absent, then stays running once created. */
          command: { executable: '/usr/bin/tail', args: ['-f', `ready-${roleId}`] },
          restart: 'always',
          restartSec: 1,
          /* A constant delay: under the default backoff a unit that keeps failing never reaches the limit. */
          restartBackoff: { maxDelayMs: 1_000, steps: 0 },
          memoryPause: { mode: 'pausable', reason: `probe ${roleId}` },
        }),
      ),
    ],
  });
  /*
   * The units go where systemd reads them; the node's policy and state are this run's alone,
   * because the host's are not the test's to change.
   */
  /* The links that name the processes lie here, and the account of the stand starts through them. */
  const stateRoot = await roots.shortRoot('devkit-probe-state-');
  await chmod(stateRoot, 0o755);
  const driver = createDefaultDevStandHostDriver({
    systemdUnitDir: '/etc/systemd/system',
    policyDir: await roots('dev-stand-policy-'),
    stateRoot,
  });
  return {
    repo,
    declaration,
    driver,
    bunPath: await realpath(process.execPath),
    unitOf: (name) => `${id}-${name}-dev.service`,
  };
}

/**
 * Removes the stand through the product, then its slice, which `devkit dev remove` keeps by
 * design, and the parent slices systemd made for its name when nothing else lives in them.
 */
async function removeProbeStand(stand: ProbeStand, parentsBefore: string[]) {
  await removeDevStand({
    declaration: stand.declaration,
    repoRoot: stand.repo,
    driver: stand.driver,
  });
  const slice = stand.declaration.slice;
  /* The units are gone already; their records go with the slice, which the product keeps. */
  await removeProbeUnits(standUnits(stand));
  for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1).reverse()) {
    if (parentsBefore.includes(parent)) continue;
    if ((await unitProperty(parent, 'SliceOf')) === '')
      await runProcess(['systemctl', 'stop', '--', parent], '/');
  }
}

/** Every unit the stand installs: its roles and its slice. */
function standUnits(stand: ProbeStand): string[] {
  return [
    ...stand.declaration.roles.map((role) => stand.unitOf(role.id)),
    stand.declaration.slice,
  ];
}

/** The parent slices of `slice` that are already active, which the cleanup must leave alone. */
/**
 * Spends a failing unit's start limit, and returns once a plain `systemctl start` is refused:
 * the state every start of this package has to undo. systemd refuses only while the burst is
 * inside the unit's start-limit window, and a loaded node can let the window pass while the burst
 * is still restarting; a burst that outlasted it is stopped and spent again, never let through.
 */
async function spendStartLimit(
  unit: string,
  site: string,
  start: () => Promise<unknown>,
): Promise<void> {
  const windowUsec = systemdDurationUsec(
    (await unitProperty(unit, 'StartLimitIntervalUSec')).trim(),
  );
  if (windowUsec === null) throw new Error(`${unit} names no start-limit window`);
  for (let attempt = 1; ; attempt += 1) {
    await runProcess(['systemctl', 'stop', '--', unit], '/');
    const burstStartedAt = Date.now();
    await start();
    await until(
      async () => {
        if ((await unitProperty(unit, 'ActiveState')) === 'failed') return true;
        if ((await unitProperty(unit, 'SubState')) === 'auto-restart')
          await runProcess(['systemctl', 'start', '--', unit], '/');
        return (await unitProperty(unit, 'ActiveState')) === 'failed';
      },
      30_000,
      `${unit} reached its start limit before the ${site} start`,
    );
    const plain = await runProcess(['systemctl', 'start', '--', unit], '/');
    if (plain.exitCode !== 0) return;
    const elapsedMs = Date.now() - burstStartedAt;
    if (elapsedMs < windowUsec / 1_000 || attempt === 3)
      throw new Error(
        `a plain start of ${unit} was accepted ${elapsedMs} ms after its burst began (attempt ${attempt}, window ${windowUsec / 1_000} ms)`,
      );
  }
}

/** The units of every role: `up` writes only the roles it is asked for and what they need. */
const installWholeStand = (stand: Awaited<ReturnType<typeof probeStand>>) =>
  applyDevStand({
    declaration: stand.declaration,
    repoRoot: stand.repo,
    driver: stand.driver,
    user: PROBE_ACCOUNT.user,
    group: PROBE_ACCOUNT.group,
    bunPath: stand.bunPath,
  });

async function activeParents(slice: string): Promise<string[]> {
  const active: string[] = [];
  for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1))
    if ((await unitProperty(parent, 'ActiveState')) === 'active') active.push(parent);
  return active;
}

nativeTest(
  'the units of a DEV stand run in the slice they declare, as the declared account',
  async () => {
    const stand = await probeStand();
    const parentsBefore = await activeParents(stand.declaration.slice);
    await adoptProbeUnits(standUnits(stand));
    try {
      await installWholeStand(stand);
      await upDevStand({
        declaration: stand.declaration,
        repoRoot: stand.repo,
        driver: stand.driver,
        roles: ['api', 'web'],
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath: stand.bunPath,
      });
      const slice = stand.declaration.slice;
      for (const role of ['api', 'web']) {
        const unit = stand.unitOf(role);
        expect(await unitProperty(unit, 'ActiveState')).toBe('active');
        expect(await unitProperty(unit, 'Slice')).toBe(slice);
        expect(await unitProperty(unit, 'User')).toBe(PROBE_ACCOUNT.user);
        /* `ps` and `top` show the name of the service; the kernel keeps its first 15 characters. */
        const pid = await unitProperty(unit, 'MainPID');
        expect((await readFile(`/proc/${pid}/comm`, 'utf8')).trim()).toBe(
          unit.replace('.service', '').slice(0, 15),
        );
        expect(await readlink(`/proc/${pid}/exe`)).toBe(stand.bunPath);
        /* The kernel's own placement, under the nested path the name implies. */
        expect(await unitProperty(unit, 'ControlGroup')).toBe(
          `/${sliceCgroupPath(slice)}/${unit}`,
        );
      }
      /* What the memory-pause control reads as the slice's members is what systemd placed there. */
      /* Every loaded unit of the stand counts, the one not started (`flaky`) included. */
      expect(
        ((await createSystemdStandControl().sliceServices(slice)) ?? []).sort(),
      ).toEqual(['api', 'flaky', 'ready', 'web'].map((role) => stand.unitOf(role)));
    } finally {
      await removeProbeStand(stand, parentsBefore);
    }
  },
  90_000,
);

nativeTest(
  'a role whose unit another role left behind runs the new definition at its own `up`',
  async () => {
    const stand = await probeStand();
    const parentsBefore = await activeParents(stand.declaration.slice);
    await adoptProbeUnits(standUnits(stand));
    const changed: DevStandDeclaration = {
      ...stand.declaration,
      roles: stand.declaration.roles.map((role) => ({
        ...role,
        environment: { PROBE_MODE: 'after' },
      })),
    };
    const up = (declaration: DevStandDeclaration, roles: string[]) =>
      upDevStand({
        declaration,
        repoRoot: stand.repo,
        driver: stand.driver,
        roles,
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath: stand.bunPath,
      });
    const earlier = async () =>
      (
        await statusDevStand({
          declaration: changed,
          repoRoot: stand.repo,
          driver: stand.driver,
          roles: ['api', 'web'],
          user: PROBE_ACCOUNT.user,
          group: PROBE_ACCOUNT.group,
          bunPath: stand.bunPath,
        })
      ).roles.map((role) => [role.unitFileState, role.runsEarlierDefinition]);
    const modeOf = async (role: string) => {
      const pid = (await unitProperty(stand.unitOf(role), 'MainPID')).trim();
      const variables = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
      return variables.find((one) => one.startsWith('PROBE_MODE=')) ?? null;
    };
    try {
      await up(stand.declaration, ['api', 'web']);
      /* systemd says a start to the second: the change must fall into a later one. */
      const startedIn = Math.floor(Date.now() / 1000);
      await until(async () => Math.floor(Date.now() / 1000) > startedIn);
      await up(changed, ['api']);
      expect([await modeOf('api'), await modeOf('web')]).toEqual([
        'PROBE_MODE=after',
        null,
      ]);
      /* The start of one role leaves the unit of the other as it is. */
      expect(await earlier()).toEqual([
        ['in-sync', false],
        ['drifted', false],
      ]);
      await up(changed, ['web']);
      expect(await modeOf('web')).toBe('PROBE_MODE=after');
      expect(await earlier()).toEqual([
        ['in-sync', false],
        ['in-sync', false],
      ]);
      /* Control: what runs its own definition is left running. */
      const pid = await unitProperty(stand.unitOf('web'), 'MainPID');
      await up(changed, ['web']);
      expect(await unitProperty(stand.unitOf('web'), 'MainPID')).toBe(pid);
    } finally {
      await removeProbeStand(stand, parentsBefore);
    }
  },
  90_000,
);

nativeTest(
  'a unit that systemd gave up on is started again by every start this package makes',
  async () => {
    const flakyRoles = ['flaky-0', 'flaky-1', 'flaky-2', 'flaky-3', 'flaky-4'];
    const stand = await probeStand({ flakyRoles });
    const parentsBefore = await activeParents(stand.declaration.slice);
    await adoptProbeUnits(standUnits(stand));
    const flakyUnits = flakyRoles.map((role) => stand.unitOf(role));
    const control = createSystemdStandControl();
    const up = (roles: string[]) =>
      upDevStand({
        declaration: stand.declaration,
        repoRoot: stand.repo,
        driver: stand.driver,
        roles,
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath: stand.bunPath,
      });
    const runtimeOwner = createSystemdRuntimeAdapter({
      nodeId: 'probe-node',
      bootId: async () => 'probe-boot',
      command: runFiniteCommand,
    });
    /*
     * Each start this package makes of a unit it manages goes through `startSystemdUnit`: the
     * memory pause giving a stand back, the node's host apps, the runtime owner, a DEV stand's
     * `up`, and a node's DEV stand roles. Each path recovers its own fallen unit so all five
     * bursts spend their start limits together.
     */
    const starts: Array<{
      role: string;
      unit: string;
      site: string;
      start: () => Promise<unknown>;
    }> = [
      {
        role: 'flaky-0',
        unit: stand.unitOf('flaky-0'),
        site: 'memory pause',
        start: () => control.start([stand.unitOf('flaky-0')]),
      },
      {
        role: 'flaky-1',
        unit: stand.unitOf('flaky-1'),
        site: 'host apps',
        start: () => createDefaultHostAppsDriver().start(stand.unitOf('flaky-1')),
      },
      {
        role: 'flaky-2',
        unit: stand.unitOf('flaky-2'),
        site: 'runtime owner',
        start: async () => {
          const unit = stand.unitOf('flaky-2');
          const definition = RuntimeDefinitionSchema.parse({
            schema: 'runtime-definition/v1',
            id: 'probe-stack',
            revision: 1,
            label: 'Probe stack',
            actions: [
              {
                id: 'flaky-2',
                target: { kind: 'systemd', domain: 'system', osUid: null, unit },
                role: 'primary',
                ownership: 'owned',
                desired: 'running',
                readiness: { kind: 'none' },
              },
            ],
          });
          const action = definition.actions[0];
          if (action?.target.kind !== 'systemd')
            throw new Error('expected a systemd action');
          const started = await runtimeOwner.start({
            action,
            target: action.target,
            definition,
            definitionId: definition.id,
            operationId: crypto.randomUUID(),
            actionId: action.id,
            signal: AbortSignal.timeout(60_000),
          });
          if (started.status !== 'ready' && started.status !== 'reused')
            throw new Error(
              `the runtime owner did not start ${unit}: ${JSON.stringify(started)}`,
            );
        },
      },
      {
        role: 'flaky-3',
        unit: stand.unitOf('flaky-3'),
        site: 'dev stand up',
        start: () => up(['flaky-3']),
      },
      {
        role: 'flaky-4',
        unit: stand.unitOf('flaky-4'),
        site: 'node dev stand roles',
        start: () =>
          startStandRoles({
            id: 'probe-stand',
            projectId: 'probe-project',
            projectRoot: stand.repo,
            permanent: false,
            recoverablePaths: ['node_modules'],
            roles: [
              {
                kind: 'systemd',
                id: 'flaky-4',
                unit: stand.unitOf('flaky-4'),
                stopTimeoutMs: 5_000,
                startTimeoutMs: 15_000,
              },
            ],
          }),
      },
    ];
    try {
      await installWholeStand(stand);
      await up(['api']);
      /*
       * Started without its ready marker, each unit fails at once and is restarted until systemd's
       * start limit stops it. Between two restarts a `Restart=always` unit is activating, so
       * `failed` is the limit; systemd keeps the result of the last exit (`exit-code`) rather than
       * naming the limit there.
       */
      await Promise.all(
        flakyRoles.map((role) =>
          rm(path.join(stand.repo, `ready-${role}`), { force: true }),
        ),
      );
      await Promise.all(
        starts.map(({ unit, site }) =>
          spendStartLimit(unit, site, () => control.start([unit])),
        ),
      );
      const fallen = await control.fallen(flakyUnits);
      expect(fallen).not.toBeNull();
      expect([...(fallen ?? [])].sort()).toEqual([...flakyUnits].sort());

      await Promise.all(
        starts.map(async ({ role, unit, site, start }) => {
          await writeFileExactMode(path.join(stand.repo, `ready-${role}`), '', {
            mode: 0o644,
          });
          await start();
          await until(
            async () =>
              (await unitProperty(unit, 'ActiveState')) === 'active' &&
              (await unitProperty(unit, 'SubState')) === 'running',
            15_000,
            `${unit} runs again after the ${site} start`,
          );
        }),
      );
      const online = await control.online(flakyUnits);
      expect(online).not.toBeNull();
      expect([...(online ?? [])].sort()).toEqual([...flakyUnits].sort());
    } finally {
      await removeProbeStand(stand, parentsBefore);
    }
  },
  300_000,
);

nativeTest(
  'a stand role run through a package script is counted started when its application says so',
  async () => {
    const stand = await probeStand({ includeReady: true });
    const parentsBefore = await activeParents(stand.declaration.slice);
    await adoptProbeUnits(standUnits(stand));
    const unit = stand.unitOf('ready');
    try {
      await upDevStand({
        declaration: stand.declaration,
        repoRoot: stand.repo,
        driver: stand.driver,
        roles: ['ready'],
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath: stand.bunPath,
      });
      expect(await unitProperty(unit, 'Type')).toBe('notify');
      expect(await unitProperty(unit, 'ActiveState')).toBe('active');
      /*
       * The unit's main process is the package manager, and the message came from its child: only
       * `NotifyAccess=all` lets systemd take it (`main` and `exec` time out, measured on systemd 259).
       */
      expect(await unitProperty(unit, 'NotifyAccess')).toBe('all');
      const mainPid = await unitProperty(unit, 'MainPID');
      const launcher = (await readFile(`/proc/${mainPid}/cmdline`, 'utf8')).split('\0');
      expect(launcher.slice(1, 3)).toEqual(['run', 'ready']);
      const forkedUs = await monotonicOf(unit, 'ExecMainStartTimestampMonotonic');
      const activeUs = await monotonicOf(unit, 'ActiveEnterTimestampMonotonic');
      expect(activeUs - forkedUs).toBeGreaterThanOrEqual(READY_AFTER_MS * 1_000);
      /* The message came from `ready()` of an application outside a release. */
      await until(
        async () =>
          (
            await runProcess(['journalctl', '--unit', unit, '--output', 'cat'], '/')
          ).stdout.includes('ready in mode local'),
        15_000,
        'the stand role logged its ready() outside a release',
      );
    } finally {
      await removeProbeStand(stand, parentsBefore);
    }
  },
  90_000,
);

/*
 * A role's restarts are the first sign of a crash loop and its start says whether it took the
 * last sync: a consumer moving its stand to systemd read both from its old supervisor and found neither in
 * `devkit dev status --json`. Each answer is systemd's, read once by the stand's own status.
 */
nativeTest(
  'status counts the restarts of a role killed twice and names when its process started',
  async () => {
    const stand = await probeStand();
    const parentsBefore = await activeParents(stand.declaration.slice);
    await adoptProbeUnits(standUnits(stand));
    await writeFileExactMode(path.join(stand.repo, 'ready-flaky'), '', { mode: 0o644 });
    const read = async () => {
      const [role] = (
        await statusDevStand({
          declaration: stand.declaration,
          repoRoot: stand.repo,
          driver: stand.driver,
          roles: ['flaky'],
        })
      ).roles;
      if (!role) throw new Error('status read no flaky role');
      return role;
    };
    try {
      await upDevStand({
        declaration: stand.declaration,
        repoRoot: stand.repo,
        driver: stand.driver,
        roles: ['flaky'],
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath: stand.bunPath,
      });
      const first = await read();
      expect(first.restarts).toBe(0);
      expect(first.startedAt).not.toBeNull();
      let pid = first.mainPid;
      let killedAt = 0;
      for (let kill = 0; kill < 2; kill += 1) {
        if (pid === null) throw new Error('the role runs no process');
        killedAt = Date.now();
        process.kill(pid, 'SIGKILL');
        const killed = pid;
        await until(
          async () => {
            const role = await read();
            return (
              role.activeState === 'active' &&
              role.mainPid !== null &&
              role.mainPid !== killed
            );
          },
          30_000,
          'systemd started the killed role again',
        );
        pid = (await read()).mainPid;
      }
      const after = await read();
      expect(after.restarts).toBe(2);
      /* systemd answers in whole seconds and restarts a second after the kill (`restartSec: 1`). */
      expect(Date.parse(after.startedAt ?? '')).toBeGreaterThanOrEqual(killedAt - 1_000);
      expect(Date.parse(after.startedAt ?? '')).toBeGreaterThan(
        Date.parse(first.startedAt ?? ''),
      );

      await downDevStand({
        declaration: stand.declaration,
        repoRoot: stand.repo,
        driver: stand.driver,
        roles: ['flaky'],
      });
      const stopped = await read();
      expect(stopped.mainPid).toBeNull();
      expect(stopped.startedAt).toBeNull();
    } finally {
      await removeProbeStand(stand, parentsBefore);
    }
  },
  120_000,
);
