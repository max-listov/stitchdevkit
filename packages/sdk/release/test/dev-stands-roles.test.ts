import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { standsOfUnits } from '../src/apps-control/methods.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import type { NodeDevStandDeclaration } from '../src/node/dev-stands/contract.ts';
import { discoverNodeDevStands } from '../src/node/dev-stands/policy-store.ts';
import {
  observeStandRoles,
  startStandRoles,
  stopStandRoles,
} from '../src/node/dev-stands/role-control.ts';
import { DevStandParkingPolicySchema } from '../src/node/settings/contract.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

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

describe('dev stands unit discovery and fail-closed validation', () => {
  test('fails closed on invalid dev-stand-parking.json, corrupt Lifecycle= metadata, and conflicting roots or lifecycles for the same stand id', async () => {
    const root = await tempRoot('dev-stands-discovery-refusals-');
    const etcDir = path.join(root, 'etc');
    const unitDir = path.join(root, 'systemd-units');
    const projectA = path.join(root, 'repo-a');
    const projectB = path.join(root, 'repo-b');
    await Promise.all(
      [etcDir, unitDir, projectA, projectB].map((dir) => mkdir(dir, { recursive: true })),
    );
    const profileFile = path.join(etcDir, 'profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-dev-node',
        environment: 'development',
        stateRoot: path.join(root, 'state'),
      })}\n`,
    );

    // Legacy `processes` key is rejected by DevStandParkingPolicySchema and by discoverNodeDevStands.
    expect(
      DevStandParkingPolicySchema.safeParse({
        schema: 'dev-stand-parking/v1',
        permanentServices: { projects: [], units: [], processes: ['legacy'] },
      }).success,
    ).toBe(false);
    await writeNodeSettings(etcDir, {
      'stand-parking': {
        permanentServices: { projects: [], units: [], processes: ['legacy'] },
      },
    });
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // Restore valid parking policy and check conflicting Root= across units of the same stand id.
    await writeNodeSettings(etcDir, { 'stand-parking': {} });
    const baseLines = [
      '[Unit]',
      'Description=demo',
      '[Service]',
      'Type=simple',
      'ExecStart=/usr/bin/bun run.ts',
      '',
    ];
    await writeFile(
      path.join(unitDir, 'conflict-api.service'),
      ownedByStand(baseLines, 'conflict-stand', 'api', projectA).contents,
    );
    await writeFile(
      path.join(unitDir, 'conflict-web.service'),
      ownedByStand(baseLines, 'conflict-stand', 'web', projectB).contents,
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // Conflicting Lifecycle= metadata across units of the same stand id fails closed.
    await writeFile(
      path.join(unitDir, 'conflict-web.service'),
      ownedByStand(baseLines, 'conflict-stand', 'web', projectA, { permanent: true })
        .contents,
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // Corrupt Lifecycle= JSON fails closed.
    await writeFile(
      path.join(unitDir, 'conflict-web.service'),
      ownedByStand(baseLines, 'conflict-stand', 'web', projectA).contents.replace(
        'Digest=',
        'Lifecycle="{bad-json"\nDigest=',
      ),
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // apps-control standsOfUnits on a healthy stand is NOT blocked by another stand's broken Lifecycle=.
    await writeFile(
      path.join(unitDir, 'healthy-api.service'),
      ownedByStand(baseLines, 'healthy-stand', 'api', projectB).contents,
    );
    const placed = await standsOfUnits({
      units: ['healthy-api.service'],
      systemdUnitDir: unitDir,
    });
    expect(placed.unplaced).toEqual([]);
    expect(placed.stands).toEqual([
      {
        root: projectB,
        roles: ['api'],
        units: ['healthy-api.service'],
        allUnits: ['healthy-api.service'],
      },
    ]);
    await rm(path.join(unitDir, 'healthy-api.service'));

    // Duplicate Lifecycle= key fails closed (must not be silently dropped as foreign).
    await writeFile(
      path.join(unitDir, 'conflict-web.service'),
      ownedByStand(baseLines, 'conflict-stand', 'web', projectA, {
        permanent: true,
      }).contents.replace('Digest=', 'Lifecycle="{\\"permanent\\":false}"\nDigest='),
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // Duplicate [X-StitchDevKit-DevStand] section fails closed.
    await writeFile(
      path.join(unitDir, 'conflict-web.service'),
      `${ownedByStand(baseLines, 'conflict-stand', 'web', projectA).contents}[X-StitchDevKit-DevStand]\nId="conflict-stand"\n`,
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // Mixed real + symlinked Root= for the same stand id fails closed as conflicting roots.
    const symlinkedProjectA = path.join(root, 'repo-a-link');
    await symlink(projectA, symlinkedProjectA);
    await writeFile(
      path.join(unitDir, 'conflict-web.service'),
      ownedByStand(baseLines, 'conflict-stand', 'web', symlinkedProjectA).contents,
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });
    await rm(path.join(unitDir, 'conflict-api.service'));
    await rm(path.join(unitDir, 'conflict-web.service'));

    // Scheduled oneshot companion .timer checks: Lifecycle= mismatch, corrupt .timer Lifecycle=, and symlinked .timer.
    const oneshotLines = [
      '[Unit]',
      'Description=nightly',
      '[Service]',
      'Type=oneshot',
      'ExecStart=/usr/bin/bun nightly.ts',
      '',
    ];
    const timerLines = [
      '[Unit]',
      'Description=nightly timer',
      '[Timer]',
      'OnUnitActiveSec=1h',
      '',
    ];
    await writeFile(
      path.join(unitDir, 'sched-nightly.service'),
      ownedByStand(oneshotLines, 'sched-stand', 'nightly', projectA, {
        permanent: true,
      }).contents,
    );
    await writeFile(
      path.join(unitDir, 'sched-nightly.timer'),
      ownedByStand(timerLines, 'sched-stand', 'nightly', projectA, {
        permanent: false,
      }).contents,
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    await writeFile(
      path.join(unitDir, 'sched-nightly.timer'),
      ownedByStand(timerLines, 'sched-stand', 'nightly', projectA).contents.replace(
        'Digest=',
        'Lifecycle="{bad"\nDigest=',
      ),
    );
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    const outsideTimer = path.join(root, 'outside-nightly.timer');
    await writeFile(
      outsideTimer,
      ownedByStand(timerLines, 'sched-stand', 'nightly', projectA, {
        permanent: true,
      }).contents,
    );
    await rm(path.join(unitDir, 'sched-nightly.timer'));
    await symlink(outsideTimer, path.join(unitDir, 'sched-nightly.timer'));
    await expect(
      discoverNodeDevStands(profileFile, { systemdUnitDir: unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });
  });

  test('discovers all installed devkit dev stands including scheduled timers and RemainAfterExit oneshots while ignoring symlinks and foreign units', async () => {
    const root = await tempRoot('dev-stands-derive-units-');
    const etcDir = path.join(root, 'etc');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'demo-repo');
    const otherRepo = path.join(root, 'other-repo');
    await Promise.all(
      [etcDir, unitDir, projectRoot, otherRepo].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );
    await writeFile(
      path.join(projectRoot, '.passport.json'),
      `${JSON.stringify({ identity: { repositoryId: 'example-org/demo', project: 'demo' } })}\n`,
    );

    const demoDecl = defineDevStand({
      id: 'demo-stand',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun', args: ['api.ts'] },
          memoryPause: { mode: 'keep', reason: 'api' },
        },
        {
          id: 'web',
          command: { executable: 'bun', args: ['web.ts'] },
          memoryPause: { mode: 'pausable', reason: 'web' },
        },
        {
          id: 'nightly',
          command: { executable: 'bun', args: ['nightly.ts'] },
          schedule: { schedule: { everyMs: 3_600_000 }, timeoutMs: 30_000 },
          memoryPause: { mode: 'keep', reason: 'scheduled' },
        },
      ],
    });
    const demoPlan = renderDevStandPlan({
      declaration: demoDecl,
      repoRoot: projectRoot,
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: {
        api: '/usr/bin/bun',
        web: '/usr/bin/bun',
        nightly: '/usr/bin/bun',
      },
    });
    for (const unit of demoPlan.units) {
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
      if (unit.timer) {
        await writeFile(path.join(unitDir, unit.timer.unit), unit.timer.contents);
      }
    }

    // RemainAfterExit=yes oneshot (e.g. a dev job role) MUST be discovered, not skipped as scheduled oneshot.
    await writeFile(
      path.join(unitDir, 'demo-stand-seed-dev.service'),
      ownedByStand(
        [
          '[Unit]',
          'Description=seed',
          '[Service]',
          'Type=oneshot',
          'RemainAfterExit=yes',
          'ExecStart=/usr/bin/bun seed.ts',
          '',
        ],
        'demo-stand',
        'seed',
        projectRoot,
      ).contents,
    );

    // Second stand with no .passport.json falls back to standId as projectId.
    const otherPlan = renderDevStandPlan({
      declaration: defineDevStand({
        id: 'other-stand',
        roles: [
          {
            id: 'worker',
            command: { executable: 'bun', args: ['y.ts'] },
            memoryPause: { mode: 'pausable', reason: 'y' },
          },
        ],
      }),
      repoRoot: otherRepo,
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { worker: '/usr/bin/bun' },
    });
    for (const unit of otherPlan.units) {
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
    }

    // Negative controls: foreign unit without [X-StitchDevKit-DevStand], symlinked unit file, and non-regular dir entry.
    await writeFile(
      path.join(unitDir, 'foreign.service'),
      '[Unit]\nDescription=foreign\n[Service]\nExecStart=/bin/true\n',
    );
    await mkdir(path.join(unitDir, 'non-regular.service'), { recursive: true });
    const firstDemoUnit = demoPlan.units[0];
    if (!firstDemoUnit) throw new Error('expected demo unit');
    const symlinkTarget = path.join(root, 'outside-unit.service');
    await writeFile(symlinkTarget, firstDemoUnit.contents);
    await symlink(symlinkTarget, path.join(unitDir, 'demo-stand-symlinked.service'));

    const profileFile = path.join(etcDir, 'profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-dev-node',
        environment: 'development',
        stateRoot: path.join(root, 'state'),
      })}\n`,
    );

    const config = await discoverNodeDevStands(profileFile, {
      systemdUnitDir: unitDir,
    });
    expect(config.stands.map((stand) => stand.id)).toEqual(['demo-stand', 'other-stand']);
    const demoStand = config.stands.find((stand) => stand.id === 'demo-stand');
    expect(demoStand?.projectId).toBe('demo');
    expect(demoStand?.roles.map((role) => `${role.id}:${role.unit}`)).toEqual([
      'api:demo-stand-api-dev.service',
      'nightly:demo-stand-nightly-dev.timer',
      'seed:demo-stand-seed-dev.service',
      'web:demo-stand-web-dev.service',
    ]);
    const otherStand = config.stands.find((stand) => stand.id === 'other-stand');
    expect(otherStand?.projectId).toBe('other-stand');
    expect(otherStand?.roles.map((role) => `${role.id}:${role.unit}`)).toEqual([
      'worker:other-stand-worker-dev.service',
    ]);
  });
});

describe('dev stands systemd role driver', () => {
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

  test('derives TimeoutStopSec up to 600_000 ms from rendered devkit dev units and refuses values above 600_000 ms', async () => {
    const root = await tempRoot('dev-stands-timeout-ceiling-');
    const etcDir = path.join(root, 'etc');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'long-worker-repo');
    await Promise.all(
      [etcDir, unitDir, projectRoot].map((dir) => mkdir(dir, { recursive: true })),
    );
    const profileFile = path.join(etcDir, 'profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-dev-node',
        environment: 'development',
        stateRoot: path.join(root, 'state'),
      })}\n`,
    );

    const rendered = renderDevStandPlan({
      declaration: defineDevStand({
        id: 'long-stand',
        roles: [
          {
            id: 'worker',
            command: { executable: 'bun', args: ['worker.ts'] },
            stopTimeoutMs: 310_000,
            memoryPause: { mode: 'keep', reason: 'worker' },
          },
        ],
      }),
      repoRoot: projectRoot,
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { worker: '/usr/bin/bun' },
    });
    for (const unit of rendered.units) {
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
    }

    const loaded = await discoverNodeDevStands(profileFile, {
      systemdUnitDir: unitDir,
    });
    const derivedStand = loaded.stands.find((entry) => entry.id === 'long-stand');
    expect(derivedStand?.roles).toEqual([
      {
        kind: 'systemd',
        id: 'worker',
        unit: 'long-stand-worker-dev.service',
        workingDirectory: projectRoot,
        stopTimeoutMs: 310_000,
        startTimeoutMs: 30_000,
      },
    ]);

    // Negative control: values above 600_000 ms are still refused by defineDevStand.
    expect(() =>
      defineDevStand({
        id: 'too-long-stand',
        roles: [
          {
            id: 'worker',
            command: { executable: 'bun', args: ['worker.ts'] },
            stopTimeoutMs: 600_001,
            memoryPause: { mode: 'keep', reason: 'worker' },
          },
        ],
      }),
    ).toThrow();
  });
});
