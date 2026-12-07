import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProcessInstance } from 'stitchkit/process';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type {
  DevStandRoleDeclaration,
  NodeDevStandDeclaration,
} from '../src/node/dev-stands/contract.ts';
import {
  observePidfileRole,
  startPidfileRole,
  stopPidfileRole,
} from '../src/node/dev-stands/pidfile-role.ts';
import {
  type LinuxProcessEntry,
  type PidfileControlDeps,
  readIsolatedProcessGroup,
} from '../src/node/dev-stands/process-isolation.ts';
import {
  observeStandRoles,
  startStandRoles,
  stopStandRoles,
} from '../src/node/dev-stands/role-control.ts';

const tempRoot = temporaryRoots();

const SAMPLE_INSTANCE: ProcessInstance = {
  platform: 'linux',
  bootId: 'boot-test-1',
  namespace: 'ns-test-1',
  startId: '1000',
};

function makeStand(
  projectRoot: string,
  roles: NodeDevStandDeclaration['roles'],
): NodeDevStandDeclaration {
  return {
    id: 'role-test-stand',
    projectId: 'example-service',
    projectRoot,
    permanent: false,
    recoverablePaths: ['node_modules'],
    roles,
  };
}

describe('dev stands pidfile isolation and PID reuse protection', () => {
  test('signals -pgid only when rawPgid === pid and zero foreign members share the group', async () => {
    const root = await tempRoot('dev-stands-pgid-');
    const pidFile = path.join(root, 'web.pid');
    const role: Extract<DevStandRoleDeclaration, { kind: 'pidfile' }> = {
      kind: 'pidfile',
      id: 'web',
      pidFile,
      startArgv: ['true'],
      stopTimeoutMs: 300,
      startTimeoutMs: 1_000,
      forceKillOnTimeout: true,
    };

    // 1) Shared PGID (rawPgid !== pid): must NEVER signal -pgid.
    await writeFile(pidFile, '5000\n');
    let aliveShared = true;
    const sharedSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const sharedTable = (): LinuxProcessEntry[] =>
      aliveShared
        ? [
            {
              pid: 100,
              parentPid: 1,
              processGroupId: 100,
              startTime: '10',
              exited: false,
            },
            {
              pid: 4000,
              parentPid: 1,
              processGroupId: 4000,
              startTime: '50',
              exited: false,
            },
            {
              pid: 5000,
              parentPid: 4000,
              processGroupId: 4000,
              startTime: '1000',
              exited: false,
            },
          ]
        : [
            {
              pid: 100,
              parentPid: 1,
              processGroupId: 100,
              startTime: '10',
              exited: false,
            },
            {
              pid: 4000,
              parentPid: 1,
              processGroupId: 4000,
              startTime: '50',
              exited: false,
            },
          ];
    expect(
      await readIsolatedProcessGroup(5000, {
        platform: 'linux',
        ownPid: 100,
        readProcessTable: async () => sharedTable(),
      }),
    ).toBeNull();
    await stopPidfileRole(role, {
      platform: 'linux',
      ownPid: 100,
      readProcessTable: async () => sharedTable(),
      expectedInstance: SAMPLE_INSTANCE,
      probeOwner: async () =>
        aliveShared
          ? { liveness: 'alive', identity: 'matched' }
          : { liveness: 'gone', identity: 'pid-gone' },
      signal: (target, signal) => {
        sharedSignals.push({ target, signal });
        if (target === 5000) aliveShared = false;
        return true;
      },
      sleep: async () => undefined,
    });
    expect(sharedSignals).toEqual([{ target: 5000, signal: 'SIGTERM' }]);

    // 2) Foreign member sharing pgid === pid: must NEVER signal -pgid.
    await writeFile(pidFile, '6000\n');
    let aliveForeign = true;
    const foreignSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const foreignTable = (): LinuxProcessEntry[] =>
      aliveForeign
        ? [
            {
              pid: 100,
              parentPid: 1,
              processGroupId: 100,
              startTime: '10',
              exited: false,
            },
            {
              pid: 6000,
              parentPid: 1,
              processGroupId: 6000,
              startTime: '1000',
              exited: false,
            },
            {
              pid: 7777,
              parentPid: 1,
              processGroupId: 6000,
              startTime: '999',
              exited: false,
            },
          ]
        : [
            {
              pid: 100,
              parentPid: 1,
              processGroupId: 100,
              startTime: '10',
              exited: false,
            },
            {
              pid: 7777,
              parentPid: 1,
              processGroupId: 6000,
              startTime: '999',
              exited: false,
            },
          ];
    expect(
      await readIsolatedProcessGroup(6000, {
        platform: 'linux',
        ownPid: 100,
        readProcessTable: async () => foreignTable(),
      }),
    ).toBeNull();
    await stopPidfileRole(role, {
      platform: 'linux',
      ownPid: 100,
      readProcessTable: async () => foreignTable(),
      expectedInstance: SAMPLE_INSTANCE,
      probeOwner: async () =>
        aliveForeign
          ? { liveness: 'alive', identity: 'matched' }
          : { liveness: 'gone', identity: 'pid-gone' },
      signal: (target, signal) => {
        foreignSignals.push({ target, signal });
        if (target === 6000) aliveForeign = false;
        return true;
      },
      sleep: async () => undefined,
    });
    expect(foreignSignals).toEqual([{ target: 6000, signal: 'SIGTERM' }]);

    // 3) Positive control: isolated group (rawPgid === pid, only descendants) DOES signal -pgid.
    await writeFile(pidFile, '8000\n');
    let aliveIsolated = true;
    const isolatedSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const isolatedTable = (): LinuxProcessEntry[] =>
      aliveIsolated
        ? [
            {
              pid: 100,
              parentPid: 1,
              processGroupId: 100,
              startTime: '10',
              exited: false,
            },
            {
              pid: 8000,
              parentPid: 1,
              processGroupId: 8000,
              startTime: '1000',
              exited: false,
            },
            {
              pid: 8001,
              parentPid: 8000,
              processGroupId: 8000,
              startTime: '1005',
              exited: false,
            },
          ]
        : [
            {
              pid: 100,
              parentPid: 1,
              processGroupId: 100,
              startTime: '10',
              exited: false,
            },
          ];
    await stopPidfileRole(role, {
      platform: 'linux',
      ownPid: 100,
      readProcessTable: async () => isolatedTable(),
      expectedInstance: SAMPLE_INSTANCE,
      probeOwner: async () =>
        aliveIsolated
          ? { liveness: 'alive', identity: 'matched' }
          : { liveness: 'gone', identity: 'pid-gone' },
      signal: (target, signal) => {
        isolatedSignals.push({ target, signal });
        if (target === -8000) aliveIsolated = false;
        return true;
      },
      sleep: async () => undefined,
    });
    expect(isolatedSignals).toEqual([
      { target: -8000, signal: 'SIGTERM' },
      { target: 8000, signal: 'SIGTERM' },
    ]);
  });

  test('refuses to signal or escalate to SIGKILL when ProcessInstance detects PID reuse', async () => {
    const root = await tempRoot('dev-stands-pid-reuse-');
    const pidFile = path.join(root, 'api.pid');
    const role: Extract<DevStandRoleDeclaration, { kind: 'pidfile' }> = {
      kind: 'pidfile',
      id: 'api',
      pidFile,
      startArgv: ['true'],
      stopTimeoutMs: 120,
      startTimeoutMs: 1_000,
      forceKillOnTimeout: true,
    };

    // 1) PID reused before stop even starts (persisted instance sidecar mismatches live PID).
    await writeFile(pidFile, '9001\n');
    await writeFile(
      `${pidFile}.instance.json`,
      `${JSON.stringify({ pid: 9001, instance: SAMPLE_INSTANCE })}\n`,
    );
    const signalsBefore: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const obs = await observePidfileRole(role, {
      platform: 'linux',
      probeOwner: async () => ({ liveness: 'alive', identity: 'reused-pid' }),
    });
    expect(obs.status).toBe('unknown');

    await expect(
      stopPidfileRole(role, {
        platform: 'linux',
        ownPid: 100,
        probeOwner: async () => ({ liveness: 'alive', identity: 'reused-pid' }),
        signal: (target, signal) => {
          signalsBefore.push({ target, signal });
          return true;
        },
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'role-stop-failed' });
    expect(signalsBefore).toEqual([]);

    // 2) PID reused mid-stop between SIGTERM and SIGKILL: refuses and NEVER sends SIGKILL.
    await writeFile(pidFile, '9002\n');
    let probeCalls = 0;
    const signalsMid: Array<{ target: number; signal: NodeJS.Signals }> = [];
    await expect(
      stopPidfileRole(role, {
        platform: 'linux',
        ownPid: 100,
        readProcessTable: async () => [
          { pid: 100, parentPid: 1, processGroupId: 100, startTime: '10', exited: false },
          {
            pid: 9002,
            parentPid: 1,
            processGroupId: 9002,
            startTime: '1000',
            exited: false,
          },
        ],
        expectedInstance: SAMPLE_INSTANCE,
        probeOwner: async () => {
          probeCalls += 1;
          /* The record is read and the process is checked once more before SIGTERM; the number changes hands after it. */
          if (probeCalls <= 2) return { liveness: 'alive', identity: 'matched' };
          return { liveness: 'alive', identity: 'reused-pid' };
        },
        signal: (target, signal) => {
          signalsMid.push({ target, signal });
          return true;
        },
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'role-stop-failed' });
    expect(signalsMid.some((entry) => entry.signal === 'SIGTERM')).toBe(true);
    expect(signalsMid.some((entry) => entry.signal === 'SIGKILL')).toBe(false);

    // 3) startPidfileRole cleans a stale dead pidfile before spawning and records fresh ProcessInstance.
    const starterScript = path.join(root, 'starter.ts');
    const daemonPidFile = path.join(root, 'daemon.pid');
    await writeFile(daemonPidFile, '999999\n');
    await writeFile(
      starterScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { spawn } from 'node:child_process';",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore' });",
        'child.unref();',
        `writeFileSync(${JSON.stringify(daemonPidFile)}, String(child.pid) + '\\n');`,
      ].join('\n'),
    );
    const liveRole: Extract<DevStandRoleDeclaration, { kind: 'pidfile' }> = {
      kind: 'pidfile',
      id: 'live',
      pidFile: daemonPidFile,
      startArgv: [process.execPath, starterScript],
      cwd: root,
      stopTimeoutMs: 5_000,
      startTimeoutMs: 5_000,
      forceKillOnTimeout: true,
    };
    try {
      await startPidfileRole(liveRole, root);
      const recorded = JSON.parse(
        await readFile(`${daemonPidFile}.instance.json`, 'utf8'),
      );
      expect(recorded.pid).toBeGreaterThan(0);
      expect(recorded.instance.startId).toBeTruthy();
      expect((await observePidfileRole(liveRole)).status).toBe('running');
      /* A role that is running is not started a second time. */
      await startPidfileRole(liveRole, root);
      expect(
        JSON.parse(await readFile(`${daemonPidFile}.instance.json`, 'utf8')),
      ).toEqual(recorded);
      expect((await readFile(daemonPidFile, 'utf8')).trim()).toBe(String(recorded.pid));
    } finally {
      await stopPidfileRole(liveRole);
    }
  });
});

describe('a pidfile role nobody recorded', () => {
  const role = (
    pidFile: string,
  ): Extract<DevStandRoleDeclaration, { kind: 'pidfile' }> => ({
    kind: 'pidfile',
    id: 'unrecorded',
    pidFile,
    startArgv: ['true'],
    stopTimeoutMs: 120,
    startTimeoutMs: 1_000,
    forceKillOnTimeout: true,
  });
  /* The process holding the number today, as every probe here sees it: alive, and a stranger to the record. */
  const livingStranger = (
    signals: Array<{ target: number; signal: NodeJS.Signals }>,
  ): PidfileControlDeps => ({
    platform: 'linux',
    ownPid: 100,
    readProcessTable: async () => [
      { pid: 100, parentPid: 1, processGroupId: 100, startTime: '10', exited: false },
      { pid: 7000, parentPid: 1, processGroupId: 7000, startTime: '900', exited: false },
    ],
    observeInstance: async () => ({ state: 'observed', instance: SAMPLE_INSTANCE }),
    signal: (target, signal) => {
      signals.push({ target, signal });
      return true;
    },
    sleep: async () => undefined,
  });

  const records: Array<[string, { pid: number; instance: ProcessInstance } | null]> = [
    ['with no record of its start', null],
    ['with a record for another number', { pid: 6999, instance: SAMPLE_INSTANCE }],
  ];
  for (const [name, sidecar] of records) {
    test(`${name} is unknown, is never signalled and is never started beside`, async () => {
      const root = await tempRoot('dev-stands-unrecorded-');
      const pidFile = path.join(root, 'web.pid');
      const marker = path.join(root, 'started');
      await writeFile(pidFile, '7000\n');
      if (sidecar !== null)
        await writeFile(`${pidFile}.instance.json`, `${JSON.stringify(sidecar)}\n`);
      const signals: Array<{ target: number; signal: NodeJS.Signals }> = [];
      const deps = livingStranger(signals);

      expect(await observePidfileRole(role(pidFile), deps)).toMatchObject({
        status: 'unknown',
        pid: null,
      });
      await expect(stopPidfileRole(role(pidFile), deps)).rejects.toMatchObject({
        code: 'role-stop-failed',
      });
      expect(signals).toEqual([]);
      await expect(
        startPidfileRole({ ...role(pidFile), startArgv: ['touch', marker] }, root, deps),
      ).rejects.toMatchObject({ code: 'role-start-failed' });
      expect(await Bun.file(marker).exists()).toBe(false);
      expect((await readFile(pidFile, 'utf8')).trim()).toBe('7000');
    });
  }

  test('whose process is gone is stopped, and its stale number is cleared', async () => {
    const root = await tempRoot('dev-stands-unrecorded-gone-');
    const pidFile = path.join(root, 'web.pid');
    await writeFile(pidFile, '7000\n');
    const deps: PidfileControlDeps = {
      platform: 'linux',
      ownPid: 100,
      readProcessTable: async () => [
        { pid: 100, parentPid: 1, processGroupId: 100, startTime: '10', exited: false },
      ],
    };
    expect((await observePidfileRole(role(pidFile), deps)).status).toBe('stopped');
    await stopPidfileRole(role(pidFile), deps);
    expect(await Bun.file(pidFile).exists()).toBe(false);
  });
});

describe('dev stands systemd and pm2 role drivers', () => {
  test('systemd driver observes, confirms active running on start, stops cleanly and fails closed', async () => {
    const root = await tempRoot('dev-stands-systemd-');
    const stateFile = path.join(root, 'unit-state.json');
    const fakeSystemctl = path.join(root, 'fake-systemctl');
    await writeFile(
      fakeSystemctl,
      [
        '#!/usr/bin/env bun',
        "import { readFileSync, writeFileSync } from 'node:fs';",
        `const stateFile = ${JSON.stringify(stateFile)};`,
        'const state = JSON.parse(readFileSync(stateFile, "utf8"));',
        'const [cmd] = Bun.argv.slice(2);',
        'if (cmd === "show") {',
        '  if (state.showFail) process.exit(1);',
        '  if (state.activateAfter > 0) {',
        '    state.activateAfter -= 1;',
        '    if (state.activateAfter === 0) { state.activeState = "active"; state.mainPid = 4321; state.tasks = 2; }',
        '    writeFileSync(stateFile, JSON.stringify(state));',
        '  }',
        '  console.log("LoadState=" + (state.loadState ?? "loaded") + "\\nActiveState=" + state.activeState + "\\nMainPID=" + state.mainPid + "\\nTasksCurrent=" + state.tasks);',
        '  process.exit(0);',
        '}',
        'if (cmd === "start") {',
        '  if (state.startExitCode !== 0) process.exit(state.startExitCode);',
        '  if (!state.stayInactiveOnStart) {',
        '    state.activeState = state.activateAfter > 0 ? "activating" : "active";',
        '    state.mainPid = state.activateAfter > 0 ? 0 : 4321;',
        '    state.tasks = state.activateAfter > 0 ? 0 : 2;',
        '    writeFileSync(stateFile, JSON.stringify(state));',
        '  }',
        '  process.exit(0);',
        '}',
        'if (cmd === "stop") {',
        '  if (state.stopExitCode !== 0) process.exit(state.stopExitCode);',
        '  if (!state.stayActiveOnStop) {',
        '    state.activeState = "inactive";',
        '    state.mainPid = 0;',
        '    state.tasks = 0;',
        '    writeFileSync(stateFile, JSON.stringify(state));',
        '  }',
        '  process.exit(0);',
        '}',
        'process.exit(1);',
      ].join('\n'),
    );
    await chmod(fakeSystemctl, 0o755);

    const stand = makeStand(root, [
      {
        kind: 'systemd',
        id: 'api',
        unit: 'demo-stand.service',
        stopTimeoutMs: 400,
        startTimeoutMs: 600,
      },
    ]);

    // Stopped -> start transitions activating -> active -> running.
    await writeFile(
      stateFile,
      JSON.stringify({
        activeState: 'inactive',
        mainPid: 0,
        tasks: 0,
        activateAfter: 2,
        startExitCode: 0,
        stopExitCode: 0,
        stayInactiveOnStart: false,
        stayActiveOnStop: false,
        showFail: false,
      }),
    );
    expect(
      (await observeStandRoles(stand, { systemctlCommand: fakeSystemctl }))[0],
    ).toEqual({
      id: 'api',
      kind: 'systemd',
      status: 'stopped',
      pid: null,
      unit: 'demo-stand.service',
      processName: null,
    });
    await startStandRoles(stand, { systemctlCommand: fakeSystemctl });
    expect(
      (await observeStandRoles(stand, { systemctlCommand: fakeSystemctl }))[0],
    ).toEqual({
      id: 'api',
      kind: 'systemd',
      status: 'running',
      pid: 4321,
      unit: 'demo-stand.service',
      processName: null,
    });

    // Stop succeeds when unit transitions to inactive.
    await stopStandRoles(stand, { systemctlCommand: fakeSystemctl });
    expect(
      (await observeStandRoles(stand, { systemctlCommand: fakeSystemctl }))[0]?.status,
    ).toBe('stopped');

    // Negative control: start command exits 0, but unit stays inactive -> role-start-failed.
    await writeFile(
      stateFile,
      JSON.stringify({
        activeState: 'inactive',
        mainPid: 0,
        tasks: 0,
        activateAfter: 0,
        startExitCode: 0,
        stopExitCode: 0,
        stayInactiveOnStart: true,
        stayActiveOnStop: false,
        showFail: false,
      }),
    );
    await expect(
      startStandRoles(stand, { systemctlCommand: fakeSystemctl }),
    ).rejects.toMatchObject({ code: 'role-start-failed' });

    // Negative control: stop fails to reach inactive -> role-quiescence-timeout.
    await writeFile(
      stateFile,
      JSON.stringify({
        activeState: 'active',
        mainPid: 4321,
        tasks: 1,
        activateAfter: 0,
        startExitCode: 0,
        stopExitCode: 0,
        stayInactiveOnStart: false,
        stayActiveOnStop: true,
        showFail: false,
      }),
    );
    await expect(
      stopStandRoles(stand, { systemctlCommand: fakeSystemctl }),
    ).rejects.toMatchObject({ code: 'role-quiescence-timeout' });

    // Negative control: a unit the manager never loaded answers `inactive` like a stopped one, and is not one.
    await writeFile(
      stateFile,
      JSON.stringify({
        loadState: 'not-found',
        activeState: 'inactive',
        mainPid: 0,
        tasks: 0,
        activateAfter: 0,
        startExitCode: 0,
        stopExitCode: 0,
        stayInactiveOnStart: false,
        stayActiveOnStop: false,
        showFail: false,
      }),
    );
    expect(
      (await observeStandRoles(stand, { systemctlCommand: fakeSystemctl }))[0]?.status,
    ).toBe('unknown');
    await expect(
      stopStandRoles(stand, { systemctlCommand: fakeSystemctl }),
    ).rejects.toMatchObject({ code: 'role-stop-failed' });
  });

  test('pm2 driver handles shared PGID, stops all cluster instances, and confirms online on start', async () => {
    const root = await tempRoot('dev-stands-pm2-');
    const pm2StateFile = path.join(root, 'pm2-state.json');
    const fakePm2 = path.join(root, 'fake-pm2');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      fakePm2,
      [
        '#!/usr/bin/env bun',
        "import { readFileSync, writeFileSync } from 'node:fs';",
        `const stateFile = ${JSON.stringify(pm2StateFile)};`,
        'const state = JSON.parse(readFileSync(stateFile, "utf8"));',
        'const [cmd] = Bun.argv.slice(2);',
        'if (cmd === "jlist") {',
        '  if (state.onlineAfter > 0) {',
        '    state.onlineAfter -= 1;',
        '    if (state.onlineAfter === 0) {',
        '      for (const item of state.entries) item.pm2_env.status = "online";',
        '    }',
        '    writeFileSync(stateFile, JSON.stringify(state));',
        '  }',
        '  console.log(JSON.stringify(state.entries));',
        '  process.exit(0);',
        '}',
        'if (cmd === "stop") {',
        '  for (const item of state.entries) {',
        '    if (state.killOnStop && item.pid > 0) {',
        '      try { process.kill(item.pid, "SIGTERM"); } catch {}',
        '    }',
        '    item.pm2_env.status = "stopped";',
        '    item.pid = 0;',
        '  }',
        '  writeFileSync(stateFile, JSON.stringify(state));',
        '  process.exit(0);',
        '}',
        'if (cmd === "start") {',
        '  if (!state.keepErroredOnStart) {',
        '    for (const item of state.entries) {',
        '      item.pm2_env.status = state.onlineAfter > 0 ? "launching" : "online";',
        '      item.pid = item.startPid ?? 5555;',
        '    }',
        '    writeFileSync(stateFile, JSON.stringify(state));',
        '  }',
        '  process.exit(0);',
        '}',
        'process.exit(1);',
      ].join('\n'),
    );
    await chmod(fakePm2, 0o755);

    const stand = makeStand(root, [
      {
        kind: 'pm2',
        id: 'cluster-web',
        processName: 'demo-web',
        pm2Command: fakePm2,
        stopTimeoutMs: 1_500,
        startTimeoutMs: 800,
      },
    ]);

    // 1) Cluster mode: 2 real worker processes; one shares PGID with a bystander.
    const worker1 = spawnUnderTest(
      [process.execPath, '-e', 'setInterval(() => {}, 1000);'],
      { cwd: root },
    );
    const worker2 = spawnUnderTest(
      [process.execPath, '-e', 'setInterval(() => {}, 1000);'],
      { cwd: root },
    );
    try {
      await writeFile(
        pm2StateFile,
        JSON.stringify({
          killOnStop: true,
          keepErroredOnStart: false,
          onlineAfter: 0,
          entries: [
            { name: 'demo-web', pid: worker1.pid, pm2_env: { status: 'online' } },
            { name: 'demo-web', pid: worker2.pid, pm2_env: { status: 'online' } },
          ],
        }),
      );
      const observed = await observeStandRoles(stand);
      expect(observed[0]).toEqual({
        id: 'cluster-web',
        kind: 'pm2',
        status: 'running',
        pid: worker1.pid,
        unit: null,
        processName: 'demo-web',
      });

      // Even if worker1 shares its PGID with a foreign process, stopPm2Role does not time out.
      await stopStandRoles(stand, {
        pidfile: {
          readProcessTable: async () => [
            {
              pid: worker1.pid,
              parentPid: 1,
              processGroupId: 99999,
              startTime: '1',
              exited: false,
            },
            {
              pid: 99999,
              parentPid: 1,
              processGroupId: 99999,
              startTime: '1',
              exited: false,
            },
            {
              pid: worker2.pid,
              parentPid: 1,
              processGroupId: 99999,
              startTime: '1',
              exited: false,
            },
          ],
        },
      });
      expect((await observeStandRoles(stand))[0]?.status).toBe('stopped');
    } finally {
      await stopProcessGroup(worker1);
      await stopProcessGroup(worker2);
    }

    // 2) Cluster mode negative control: worker2 lingers alive after pm2 stop -> role-quiescence-timeout.
    const lingeringWorker = spawnUnderTest(
      [process.execPath, '-e', 'setInterval(() => {}, 1000);'],
      { cwd: root },
    );
    try {
      await writeFile(
        pm2StateFile,
        JSON.stringify({
          killOnStop: false,
          keepErroredOnStart: false,
          onlineAfter: 0,
          entries: [
            { name: 'demo-web', pid: 0, pm2_env: { status: 'stopped' } },
            {
              name: 'demo-web',
              pid: lingeringWorker.pid,
              pm2_env: { status: 'online' },
            },
          ],
        }),
      );
      const shortStopStand = makeStand(root, [
        {
          kind: 'pm2',
          id: 'cluster-web',
          processName: 'demo-web',
          pm2Command: fakePm2,
          stopTimeoutMs: 300,
          startTimeoutMs: 500,
        },
      ]);
      await expect(stopStandRoles(shortStopStand)).rejects.toMatchObject({
        code: 'role-quiescence-timeout',
      });
    } finally {
      await stopProcessGroup(lingeringWorker);
    }

    // 3) Start confirms all cluster instances reach online (and refuses when one stays errored).
    await writeFile(
      pm2StateFile,
      JSON.stringify({
        killOnStop: false,
        keepErroredOnStart: false,
        onlineAfter: 2,
        entries: [
          { name: 'demo-web', pid: 0, startPid: 7001, pm2_env: { status: 'stopped' } },
          { name: 'demo-web', pid: 0, startPid: 7002, pm2_env: { status: 'stopped' } },
        ],
      }),
    );
    await startStandRoles(stand);
    expect((await observeStandRoles(stand))[0]?.status).toBe('running');

    await writeFile(
      pm2StateFile,
      JSON.stringify({
        killOnStop: false,
        keepErroredOnStart: true,
        onlineAfter: 0,
        entries: [
          { name: 'demo-web', pid: 7001, pm2_env: { status: 'online' } },
          { name: 'demo-web', pid: 0, pm2_env: { status: 'errored' } },
        ],
      }),
    );
    await expect(startStandRoles(stand)).rejects.toMatchObject({
      code: 'role-start-failed',
    });

    // 4) A process this daemon does not list was never given to it (another account's PM2, or none): not a stopped role.
    await writeFile(
      pm2StateFile,
      JSON.stringify({
        killOnStop: false,
        keepErroredOnStart: false,
        onlineAfter: 0,
        entries: [{ name: 'another-stand', pid: 7003, pm2_env: { status: 'online' } }],
      }),
    );
    expect((await observeStandRoles(stand))[0]?.status).toBe('unknown');
    await expect(stopStandRoles(stand)).rejects.toMatchObject({
      code: 'role-stop-failed',
    });
  });
});
