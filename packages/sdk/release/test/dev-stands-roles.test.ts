import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import {
  type NodeDevStandDeclaration,
  NodeDevStandsPolicySchema,
} from '../src/node/dev-stands/contract.ts';
import { readNodeDevStandsPolicy } from '../src/node/dev-stands/policy-store.ts';
import {
  observeStandRoles,
  startStandRoles,
  stopStandRoles,
} from '../src/node/dev-stands/role-control.ts';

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

describe('dev stands role schema refusals and devkit-dev unit derivation', () => {
  test('refuses removed role kinds by name and points to devkit.dev.ts', async () => {
    const root = await tempRoot('dev-stands-refused-kinds-');
    const etcDir = path.join(root, 'etc');
    await mkdir(etcDir, { recursive: true });
    const profileFile = path.join(etcDir, 'apps-profile.json');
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

    const legacyCases = [
      {
        kind: 'pidfile',
        role: {
          kind: 'pidfile',
          id: 'web',
          pidFile: '/tmp/web.pid',
          startArgv: ['bun', 'run.ts'],
        },
      },
      {
        kind: 'pm2',
        role: {
          kind: 'pm2',
          id: 'web',
          processName: 'demo-web',
        },
      },
    ];

    for (const testCase of legacyCases) {
      const policy = {
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
        stands: [
          {
            id: 'demo-stand',
            projectId: 'example-service',
            projectRoot: root,
            roles: [testCase.role],
          },
        ],
      };

      const parsed = NodeDevStandsPolicySchema.safeParse(policy);
      expect(parsed.success).toBe(false);
      if (parsed.success) throw new Error('expected parse refusal');
      const joined = parsed.error.issues.map((issue) => issue.message).join(' | ');
      expect(joined).toContain(`"${testCase.kind}"`);
      expect(joined).toContain('devkit.dev.ts');
      expect(joined).toContain('defineDevStand');

      await writeFile(
        path.join(etcDir, 'dev-stands.json'),
        `${JSON.stringify(policy)}\n`,
      );
      await expect(
        readNodeDevStandsPolicy(profileFile, { systemdUnitDir: null }),
      ).rejects.toThrow(`"${testCase.kind}"`);
      await expect(
        readNodeDevStandsPolicy(profileFile, { systemdUnitDir: null }),
      ).rejects.toThrow('devkit.dev.ts');
    }
  });

  test('derives stand roles from devkit-dev units matching Id and Root when roles is omitted, keeping explicit systemd roles', async () => {
    const root = await tempRoot('dev-stands-derive-units-');
    const etcDir = path.join(root, 'etc');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'demo-repo');
    const otherRepo = path.join(root, 'other-repo');
    const externalRepo = path.join(root, 'external-repo');
    await Promise.all(
      [etcDir, unitDir, projectRoot, otherRepo, externalRepo].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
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

    // Negative controls: same Id with wrong Root, same Root with wrong Id, and symlinked unit file.
    const wrongRootPlan = renderDevStandPlan({
      declaration: defineDevStand({
        id: 'demo-stand',
        roles: [
          {
            id: 'stranger-root',
            command: { executable: 'bun', args: ['x.ts'] },
            memoryPause: { mode: 'pausable', reason: 'x' },
          },
        ],
      }),
      repoRoot: otherRepo,
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { 'stranger-root': '/usr/bin/bun' },
    });
    for (const unit of wrongRootPlan.units) {
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
    }

    const wrongIdPlan = renderDevStandPlan({
      declaration: defineDevStand({
        id: 'other-stand',
        roles: [
          {
            id: 'stranger-id',
            command: { executable: 'bun', args: ['y.ts'] },
            memoryPause: { mode: 'pausable', reason: 'y' },
          },
        ],
      }),
      repoRoot: projectRoot,
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { 'stranger-id': '/usr/bin/bun' },
    });
    for (const unit of wrongIdPlan.units) {
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
    }

    const firstDemoUnit = demoPlan.units[0];
    if (!firstDemoUnit) throw new Error('expected demo unit');
    const symlinkTarget = path.join(root, 'outside-unit.service');
    await writeFile(symlinkTarget, firstDemoUnit.contents);
    await symlink(symlinkTarget, path.join(unitDir, 'demo-stand-symlinked.service'));

    const profileFile = path.join(etcDir, 'apps-profile.json');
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
    await writeFile(
      path.join(etcDir, 'dev-stands.json'),
      `${JSON.stringify({
        schema: 'node-dev-stands-policy/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
        stands: [
          {
            id: 'demo-stand',
            projectId: 'demo',
            projectRoot,
          },
          {
            id: 'external-stand',
            projectId: 'external',
            projectRoot: externalRepo,
            roles: [
              {
                kind: 'systemd',
                id: 'custom',
                unit: 'external-daemon.service',
              },
            ],
          },
        ],
      })}\n`,
    );

    const policy = await readNodeDevStandsPolicy(profileFile, {
      systemdUnitDir: unitDir,
    });
    expect(policy).not.toBeNull();
    const demoStand = policy?.stands.find((stand) => stand.id === 'demo-stand');
    expect(demoStand?.roles.map((role) => `${role.id}:${role.unit}`)).toEqual([
      'api:demo-stand-api-dev.service',
      'nightly:demo-stand-nightly-dev.timer',
      'web:demo-stand-web-dev.service',
    ]);
    const externalStand = policy?.stands.find((stand) => stand.id === 'external-stand');
    expect(externalStand?.roles.map((role) => `${role.id}:${role.unit}`)).toEqual([
      'custom:external-daemon.service',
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

  test('aligns dev-stands.json role timeout ceiling with devkit.dev.ts (600_000 ms) and derives TimeoutStopSec for omitted roles', async () => {
    const root = await tempRoot('dev-stands-timeout-ceiling-');
    const etcDir = path.join(root, 'etc');
    const unitDir = path.join(root, 'systemd-units');
    const projectRoot = path.join(root, 'long-worker-repo');
    await Promise.all(
      [etcDir, unitDir, projectRoot].map((dir) => mkdir(dir, { recursive: true })),
    );
    const profileFile = path.join(etcDir, 'apps-profile.json');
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
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { worker: '/usr/bin/bun' },
    });
    for (const unit of rendered.units) {
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
    }

    const policy = {
      schema: 'node-dev-stands-policy/v1',
      autoPark: { enabled: false, defaultIdleAfterSeconds: 3_600 },
      stands: [
        {
          id: 'explicit-stand',
          projectId: 'example-service',
          projectRoot,
          roles: [
            {
              kind: 'systemd',
              id: 'worker',
              unit: 'example-worker-dev.service',
              stopTimeoutMs: 310_000,
              startTimeoutMs: 180_000,
            },
          ],
        },
        {
          id: 'long-stand',
          projectId: 'example-service',
          projectRoot,
        },
      ],
    };
    await writeFile(path.join(etcDir, 'dev-stands.json'), `${JSON.stringify(policy)}\n`);

    const loaded = await readNodeDevStandsPolicy(profileFile, {
      systemdUnitDir: unitDir,
    });
    expect(loaded).not.toBeNull();
    const explicitStand = loaded?.stands.find((entry) => entry.id === 'explicit-stand');
    expect(explicitStand?.roles[0]?.stopTimeoutMs).toBe(310_000);
    expect(explicitStand?.roles[0]?.startTimeoutMs).toBe(180_000);
    const derivedStand = loaded?.stands.find((entry) => entry.id === 'long-stand');
    expect(derivedStand?.roles).toEqual([
      {
        kind: 'systemd',
        id: 'worker',
        unit: 'long-stand-worker-dev.service',
        stopTimeoutMs: 310_000,
        startTimeoutMs: 30_000,
      },
    ]);

    // Negative control: values above 600_000 ms are still refused.
    const tooLarge = NodeDevStandsPolicySchema.safeParse({
      ...policy,
      stands: [
        {
          id: 'explicit-stand',
          projectId: 'example-service',
          projectRoot,
          roles: [
            {
              kind: 'systemd',
              id: 'worker',
              unit: 'example-worker-dev.service',
              stopTimeoutMs: 600_001,
              startTimeoutMs: 180_000,
            },
          ],
        },
      ],
    });
    expect(tooLarge.success).toBe(false);
  });
});
