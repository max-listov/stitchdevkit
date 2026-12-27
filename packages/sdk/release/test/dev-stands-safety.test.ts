import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  requireProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { DevStandLifecycle } from '../src/dev-stand/lifecycle-contract.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import { runNodeDevStandCli } from '../src/node/dev-stands/cli.ts';
import { DevStandError } from '../src/node/dev-stands/errors.ts';
import {
  parkDevStand,
  sweepIdleDevStands,
  wakeDevStand,
} from '../src/node/dev-stands/park-wake.ts';
import {
  discoverNodeDevStands,
  extendDevStand,
  pinDevStand,
  unpinDevStand,
} from '../src/node/dev-stands/policy-store.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import {
  DEV_STAND_PARKING_PREFIX,
  validateRecoverablePath,
} from '../src/node/dev-stands/recoverable-path-validation.ts';
import {
  removeParkingLeftovers,
  removeRecoverablePaths,
} from '../src/node/dev-stands/recoverable-paths.ts';
import { NodeCliUsageError } from '../src/node/release/cli-arguments.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { admitRun } from '../src/run/admission.ts';
import { NO_PROCESSES } from './fixtures/no-processes.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

interface FixtureStand {
  id: string;
  projectId?: string;
  projectRoot: string;
  unitName?: string;
  roleId?: string;
  stopTimeoutMs?: number;
  lifecycle?: DevStandLifecycle;
  rawLifecycleLine?: string;
}

async function createNodeFixture(input: {
  stands?: FixtureStand[];
  parkingPolicy?: Record<string, unknown>;
  projectRoot?: string;
  lifecycle?: DevStandLifecycle;
  rawLifecycleLine?: string;
}): Promise<{
  root: string;
  profileFile: string;
  unitDir: string;
  stateRoot: string;
  projectRoot: string;
  roleOptions: { systemctlCommand: string };
}> {
  const root = await tempRoot('dev-stands-safety-');
  const etcDir = path.join(root, 'etc');
  const stateRoot = path.join(root, 'state');
  const unitDir = path.join(root, 'systemd-units');
  const projectRoot = input.projectRoot ?? path.join(root, 'demo-stand');
  await mkdir(etcDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await mkdir(unitDir, { recursive: true });
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
  await writeFile(path.join(projectRoot, 'src/index.ts'), 'export const ok = true;\n');
  await writeFile(
    path.join(projectRoot, 'node_modules/pkg/data.txt'),
    'reclaimable payload\n',
  );

  const stands: FixtureStand[] = input.stands ?? [
    {
      id: 'demo-stand',
      projectId: 'example-service',
      projectRoot,
      ...(input.lifecycle !== undefined ? { lifecycle: input.lifecycle } : {}),
      ...(input.rawLifecycleLine !== undefined
        ? { rawLifecycleLine: input.rawLifecycleLine }
        : {}),
    },
  ];

  for (const stand of stands) {
    if (stand.projectId) {
      await writeFile(
        path.join(stand.projectRoot, '.passport.json'),
        `${JSON.stringify({
          identity: {
            repositoryId: `example-org/${stand.projectId}`,
            project: stand.projectId,
          },
        })}\n`,
      );
    }
    const unitName = stand.unitName ?? `${stand.id}-web-dev.service`;
    const roleId = stand.roleId ?? 'web';
    const lines = [
      '[Unit]',
      `Description=${stand.id}`,
      '[Service]',
      'Type=simple',
      ...(stand.stopTimeoutMs !== undefined
        ? [`TimeoutStopSec=${Math.max(1, Math.ceil(stand.stopTimeoutMs / 1000))}`]
        : []),
      'ExecStart=/usr/bin/bun run.ts',
      '',
    ];
    let rendered = ownedByStand(
      lines,
      stand.id,
      roleId,
      stand.projectRoot,
      stand.lifecycle,
    ).contents;
    if (stand.rawLifecycleLine !== undefined) {
      rendered = rendered.replace('Digest=', `${stand.rawLifecycleLine}\nDigest=`);
    }
    await writeFile(path.join(unitDir, unitName), rendered);
  }

  const fakeSystemctl = path.join(root, 'fake-systemctl-inactive');
  await writeFile(
    fakeSystemctl,
    [
      '#!/usr/bin/env bun',
      'const [cmd] = Bun.argv.slice(2);',
      'if (cmd === "show") {',
      '  console.log("LoadState=loaded\\nActiveState=inactive\\nMainPID=0\\nTasksCurrent=0");',
      '  process.exit(0);',
      '}',
      'process.exit(0);',
    ].join('\n'),
  );
  await chmod(fakeSystemctl, 0o755);

  const profileFile = path.join(etcDir, 'profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-dev-node',
      environment: 'development',
      stateRoot,
    })}\n`,
  );
  await writeNodeSettings(etcDir, {
    'stand-parking': {
      autoPark: { enabled: true, defaultIdleAfterSeconds: 60 },
      ...input.parkingPolicy,
    },
  });
  return {
    root,
    profileFile,
    unitDir,
    stateRoot,
    projectRoot,
    roleOptions: { systemctlCommand: fakeSystemctl },
  };
}

describe('dev stands path safety and fail-closed guards', () => {
  test('denylist and leaf allowlist reject every protected or non-recoverable path', async () => {
    const forbidden = [
      '.git',
      '.hg',
      '.svn',
      'src',
      'prisma',
      'migrations',
      'data',
      'db',
      'database',
      'databases',
      'volumes',
      'uploads',
      'storage',
      'secrets',
      'certs',
      'keys',
      'docs',
      '.env',
      '.env.local',
      '.env.production',
      'data/app.sqlite',
      'app.sqlite-wal',
      'store.db',
      'init.sql',
      'tls.pem',
      'tls.key',
      'package.json',
      'bun.lock',
      'package-lock.json',
      'tsconfig.json',
      '.passport.json',
      '..',
      '../outside/node_modules',
      '/etc/passwd',
      'apps/web',
      'apps/web/src/node_modules',
      'data/node_modules',
      'Data/dist',
      'SRC/node_modules',
      '.Git/.cache',
    ];
    for (const candidate of forbidden) {
      expect(() => validateRecoverablePath(candidate)).toThrow(DevStandError);
      try {
        validateRecoverablePath(candidate);
      } catch (error) {
        expect(error).toBeInstanceOf(DevStandError);
        if (error instanceof DevStandError) {
          expect(error.code).toBe('recoverable-path-forbidden');
        }
      }
    }
    expect(validateRecoverablePath('node_modules')).toBe('node_modules');
    expect(validateRecoverablePath('apps/web/.next')).toBe('apps/web/.next');
    expect(validateRecoverablePath('packages/api/dist')).toBe('packages/api/dist');

    // A forbidden path alongside a valid recoverable path is refused at discovery parse time with zero deletions.
    const root = await tempRoot('dev-stands-atomic-refusal-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      rawLifecycleLine: `Lifecycle=${JSON.stringify(JSON.stringify({ recoverablePaths: ['node_modules', '.env'] }))}`,
    });
    await writeFile(path.join(fixture.projectRoot, '.env'), 'SECRET=keep\n');
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: fixture.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });
    expect(
      await Bun.file(
        path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
      ).exists(),
    ).toBe(true);
    expect(await Bun.file(path.join(fixture.projectRoot, '.env')).exists()).toBe(true);
  });

  test('symlinks at target, intermediate directory or projectRoot are refused with zero deletions', async () => {
    const root = await tempRoot('dev-stands-symlinks-');
    const outside = path.join(root, 'outside-protected');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'keep.txt'), 'precious\n');

    // 1) Target symlink
    const p1 = path.join(root, 'stand-target-link');
    const f1 = await createNodeFixture({
      projectRoot: p1,
      lifecycle: { recoverablePaths: ['dist'] },
    });
    await symlink(outside, path.join(p1, 'dist'));
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: f1.profileFile,
        systemdUnitDir: f1.unitDir,
        roleOptions: f1.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'recoverable-path-symlink' });
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious\n');

    // 2) Intermediate symlink
    const p2 = path.join(root, 'stand-mid-link');
    const f2 = await createNodeFixture({
      projectRoot: p2,
      lifecycle: { recoverablePaths: ['apps/web/node_modules'] },
    });
    await mkdir(path.join(p2, 'apps'), { recursive: true });
    await symlink(outside, path.join(p2, 'apps/web'));
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: f2.profileFile,
        systemdUnitDir: f2.unitDir,
        roleOptions: f2.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'recoverable-path-symlink' });
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious\n');

    // 3) Symlinked projectRoot
    const realProject = path.join(root, 'real-project');
    await mkdir(path.join(realProject, 'src'), { recursive: true });
    await writeFile(path.join(realProject, 'src/a.ts'), 'export const a = 1;\n');
    const linkedProject = path.join(root, 'linked-project');
    await symlink(realProject, linkedProject);
    const f3Root = await tempRoot('dev-stands-root-link-');
    const f3UnitDir = path.join(f3Root, 'systemd-units');
    await mkdir(path.join(f3Root, 'etc'), { recursive: true });
    await mkdir(path.join(f3Root, 'state'), { recursive: true });
    await mkdir(f3UnitDir, { recursive: true });
    const f3Profile = path.join(f3Root, 'etc/profile.json');
    await writeFile(
      f3Profile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-dev-node',
        environment: 'development',
        stateRoot: path.join(f3Root, 'state'),
      })}\n`,
    );
    await writeFile(
      path.join(f3UnitDir, 'demo-stand-web-dev.service'),
      ownedByStand(
        [
          '[Unit]',
          'Description=linked',
          '[Service]',
          'Type=simple',
          'ExecStart=/usr/bin/bun run.ts',
          '',
        ],
        'demo-stand',
        'web',
        linkedProject,
      ).contents,
    );
    const read = await readNodeDevStands({
      profileFile: f3Profile,
      systemdUnitDir: f3UnitDir,
      roleOptions: f1.roleOptions,
    });
    expect(read.stands[0]?.state).toBe('unknown');
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: f3Profile,
        systemdUnitDir: f3UnitDir,
        roleOptions: f1.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'recoverable-path-symlink' });
  });

  test('permanent services and built-in infrastructure prefixes refuse manual park and idle sweep', async () => {
    const root = await tempRoot('dev-stands-permanent-');
    const mkStand = async (name: string) => {
      const dir = path.join(root, name);
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await mkdir(path.join(dir, 'node_modules'), { recursive: true });
      await writeFile(path.join(dir, 'src/main.ts'), 'export const x = 1;\n');
      await writeFile(path.join(dir, 'node_modules/a.txt'), 'a\n');
      return dir;
    };
    const [d1, d2, d3, d4, d5, d6] = await Promise.all([
      mkStand('flag-perm'),
      mkStand('list-perm'),
      mkStand('unit-perm'),
      mkStand('infra-devkit'),
      mkStand('infra-wire'),
      mkStand('infra-build'),
    ]);
    const fixture = await createNodeFixture({
      projectRoot: d1,
      parkingPolicy: {
        autoPark: { enabled: true, defaultIdleAfterSeconds: 1 },
        permanentServices: {
          projects: ['protected-project'],
          units: ['db-primary'],
        },
      },
      stands: [
        {
          id: 'perm-flag',
          projectId: 'example-a',
          projectRoot: d1,
          lifecycle: { permanent: true, recoverablePaths: ['node_modules'] },
        },
        {
          id: 'perm-project',
          projectId: 'protected-project',
          projectRoot: d2,
          lifecycle: { recoverablePaths: ['node_modules'] },
        },
        {
          id: 'perm-unit',
          projectId: 'example-unit',
          projectRoot: d3,
          roleId: 'db',
          unitName: 'db-primary.service',
          lifecycle: { recoverablePaths: ['node_modules'] },
        },
        {
          id: 'stitchdevkit-agent',
          projectId: 'agent',
          projectRoot: d4,
          roleId: 'web',
          unitName: 'agent-web-dev.service',
          lifecycle: { recoverablePaths: ['node_modules'] },
        },
        {
          id: 'stitchwire-stand',
          projectId: 'example-d',
          projectRoot: d5,
          roleId: 'wire',
          unitName: 'demo-wire-dev.service',
          lifecycle: { recoverablePaths: ['node_modules'] },
        },
        {
          id: 'devkitbuild-stand',
          projectId: 'example-f',
          projectRoot: d6,
          roleId: 'build',
          unitName: 'demo-build-dev.service',
          lifecycle: { recoverablePaths: ['node_modules'] },
        },
        {
          id: 'reserved-unit-stand',
          projectId: 'example-e',
          projectRoot: d5,
          roleId: 'infra',
          unitName: 'stitchwire-node.service',
          lifecycle: { recoverablePaths: ['node_modules'] },
        },
      ],
    });
    // A unit with a reserved infrastructure name is never even discovered as a dev stand.
    const discovered = await discoverNodeDevStands(fixture.profileFile, {
      systemdUnitDir: fixture.unitDir,
    });
    expect(discovered.stands.some((entry) => entry.id === 'reserved-unit-stand')).toBe(
      false,
    );
    for (const id of [
      'perm-flag',
      'perm-project',
      'perm-unit',
      'stitchdevkit-agent',
      'stitchwire-stand',
      'devkitbuild-stand',
    ]) {
      await expect(
        parkDevStand({
          procRoot: NO_PROCESSES,
          standId: id,
          profileFile: fixture.profileFile,
          systemdUnitDir: fixture.unitDir,
          roleOptions: fixture.roleOptions,
        }),
      ).rejects.toMatchObject({ code: 'stand-permanent' });
    }
    const swept = await sweepIdleDevStands({
      procRoot: NO_PROCESSES,
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
      now: () => new Date(Date.now() + 3_600_000),
    });
    expect(swept.actions.every((entry) => entry.action === 'skipped-permanent')).toBe(
      true,
    );
  });

  test('active run admission blocks park and unreadable admissions fail closed', async () => {
    const root = await tempRoot('dev-stands-admissions-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({ projectRoot });
    /* The run works in the stand's tree; a run elsewhere on the node does not hold its park. */
    const standWork = spawnUnderTest(['sleep', '300'], {
      cwd: fixture.projectRoot,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const admitted = await admitRun({
      stateRoot: fixture.stateRoot,
      concurrentRuns: 2,
      label: 'active-test-run',
      pid: standWork.pid,
    });
    expect(admitted.status).toBe('admitted');
    if (admitted.status !== 'admitted') throw new Error('expected admitted run');
    try {
      await expect(
        parkDevStand({
          procRoot: NO_PROCESSES,
          standId: 'demo-stand',
          profileFile: fixture.profileFile,
          systemdUnitDir: fixture.unitDir,
          roleOptions: fixture.roleOptions,
        }),
      ).rejects.toMatchObject({ code: 'stand-active-run' });
      expect(
        await Bun.file(
          path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
        ).exists(),
      ).toBe(true);
    } finally {
      await admitted.release();
      await stopProcessGroup(standWork);
    }

    // Corrupt run-admissions.json -> fail-closed: activity unavailable, state unknown, park refused.
    await writeFile(
      path.join(fixture.stateRoot, 'run-admissions.json'),
      '{not-valid-json',
    );
    const observed = await readNodeDevStands({
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(observed.stands[0]?.activity.status).toBe('unavailable');
    expect(observed.stands[0]?.state).toBe('unknown');
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: fixture.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'activity-unavailable' });
    const swept = await sweepIdleDevStands({
      procRoot: NO_PROCESSES,
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
      now: () => new Date(Date.now() + 3_600_000),
    });
    expect(swept.actions[0]?.action).toBe('skipped-unknown');
  });

  test('non-quiescent or unloaded systemd role aborts park before deleting a single file', async () => {
    const root = await tempRoot('dev-stands-quiescence-');
    const projectRoot = path.join(root, 'demo-stand');
    const stateFile = path.join(root, 'unit-state.json');
    const fakeSystemctl = path.join(root, 'fake-systemctl');
    await writeFile(
      fakeSystemctl,
      [
        '#!/usr/bin/env bun',
        "import { readFileSync } from 'node:fs';",
        `const stateFile = ${JSON.stringify(stateFile)};`,
        'const state = JSON.parse(readFileSync(stateFile, "utf8"));',
        'const [cmd] = Bun.argv.slice(2);',
        'if (cmd === "show") {',
        '  console.log("LoadState=" + state.loadState + "\\nActiveState=" + state.activeState + "\\nMainPID=" + state.mainPid + "\\nTasksCurrent=" + state.tasks);',
        '  process.exit(0);',
        '}',
        'if (cmd === "stop") { process.exit(state.stopExitCode ?? 0); }',
        'process.exit(1);',
      ].join('\n'),
    );
    await chmod(fakeSystemctl, 0o755);

    const fixture = await createNodeFixture({
      projectRoot,
      stands: [
        {
          id: 'demo-stand',
          projectId: 'example-service',
          projectRoot,
          roleId: 'stubborn-worker',
          unitName: 'demo-stubborn.service',
          stopTimeoutMs: 1_000,
        },
      ],
    });

    // 1) Unloaded unit -> unknown -> role-stop-failed, zero deletions.
    await writeFile(
      stateFile,
      JSON.stringify({
        loadState: 'not-found',
        activeState: 'inactive',
        mainPid: 0,
        tasks: 0,
      }),
    );
    const unloaded = await readNodeDevStands({
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: { systemctlCommand: fakeSystemctl },
    });
    expect(unloaded.stands[0]?.roles[0]?.status).toBe('unknown');
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: { systemctlCommand: fakeSystemctl },
      }),
    ).rejects.toMatchObject({ code: 'role-stop-failed' });
    expect(
      await Bun.file(
        path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
      ).exists(),
    ).toBe(true);

    // 2) Active unit that never transitions to inactive after stop -> role-quiescence-timeout, zero deletions.
    await writeFile(
      stateFile,
      JSON.stringify({
        loadState: 'loaded',
        activeState: 'active',
        mainPid: 4321,
        tasks: 1,
        stopExitCode: 0,
      }),
    );
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: { systemctlCommand: fakeSystemctl },
      }),
    ).rejects.toMatchObject({ code: 'role-quiescence-timeout' });
    expect(
      await Bun.file(
        path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
      ).exists(),
    ).toBe(true);
  });

  test('corrupt settings and corrupt state.json fail closed and never overwrite corrupt state', async () => {
    const root = await tempRoot('dev-stands-corrupt-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({ projectRoot });
    const stateFile = path.join(fixture.stateRoot, 'dev-stands/state.json');
    await mkdir(path.dirname(stateFile), { recursive: true });
    const corruptBytes = '{"schema":"node-dev-stands-state/v1","stands":BROKEN';
    await writeFile(stateFile, corruptBytes);

    await expect(
      readNodeDevStands({
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: fixture.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: fixture.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    await expect(
      wakeDevStand({
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: fixture.roleOptions,
      }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    await expect(
      pinDevStand({
        standId: 'demo-stand',
        until: new Date(Date.now() + 3_600_000).toISOString(),
        reason: 'hold',
        setBy: 'operator',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    expect(await readFile(stateFile, 'utf8')).toBe(corruptBytes);

    // A setting nobody can read fails closed too, and so does a file that is no settings at all.
    await writeNodeSettings(path.dirname(fixture.profileFile), {
      'stand-parking': { unknownField: true },
    });
    await expect(
      discoverNodeDevStands(fixture.profileFile, { systemdUnitDir: fixture.unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });
    const settingsFile = path.join(path.dirname(fixture.profileFile), NODE_SETTINGS_FILE);
    await writeFile(settingsFile, '{ broken');
    await expect(
      discoverNodeDevStands(fixture.profileFile, { systemdUnitDir: fixture.unitDir }),
    ).rejects.toMatchObject({ code: 'policy-unreadable' });

    // Unreadable / non-directory systemdUnitDir fails closed with policy-unreadable.
    await writeFile(settingsFile, '{}\n');
    const notADir = path.join(root, 'not-a-unit-dir');
    await writeFile(notADir, 'plain-file\n');
    await expect(
      discoverNodeDevStands(fixture.profileFile, { systemdUnitDir: notADir }),
    ).rejects.toMatchObject({
      code: 'policy-unreadable',
    });
  });

  test('leftover .devkit-parking-* directories are ignored by activity scan and cleaned up by park', async () => {
    const root = await tempRoot('dev-stands-leftover-parking-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({ projectRoot });
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(projectRoot, 'src/index.ts'), oldTime, oldTime);
    await utimes(path.join(projectRoot, '.passport.json'), oldTime, oldTime);

    const leftoverDir = path.join(projectRoot, '.devkit-parking-abandoned-1234');
    await mkdir(path.join(leftoverDir, 'sub'), { recursive: true });
    await writeFile(path.join(leftoverDir, 'sub/stale.bin'), 'leftover-data\n');

    const observed = await readNodeDevStands({
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(observed.stands[0]?.activity.status).toBe('measured');
    expect(observed.stands[0]?.activity.sourceFileCount).toBe(2);
    expect(observed.stands[0]?.state).toBe('idle');

    const parked = await parkDevStand({
      procRoot: NO_PROCESSES,
      standId: 'demo-stand',
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(parked.state).toBe('cold');
    expect(await Bun.file(path.join(leftoverDir, 'sub/stale.bin')).exists()).toBe(false);
    expect(await Bun.file(leftoverDir).exists()).toBe(false);

    /* A cold stand is never parked again: what a killed park left in it goes with the sweep. */
    const lateLeftover = path.join(projectRoot, '.devkit-parking-killed-5678');
    await mkdir(lateLeftover, { recursive: true });
    await writeFile(path.join(lateLeftover, 'stale.bin'), 'leftover-data\n');
    const swept = await sweepIdleDevStands({
      procRoot: NO_PROCESSES,
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(swept.actions).toEqual([
      {
        standId: 'demo-stand',
        action: 'already-cold',
        detail: expect.stringContaining('an interrupted park left behind'),
      },
    ]);
    expect(await Bun.file(path.join(lateLeftover, 'stale.bin')).exists()).toBe(false);
    expect(
      (
        await sweepIdleDevStands({
          procRoot: NO_PROCESSES,
          profileFile: fixture.profileFile,
          systemdUnitDir: fixture.unitDir,
          roleOptions: fixture.roleOptions,
        })
      ).actions,
    ).toEqual([{ standId: 'demo-stand', action: 'already-cold' }]);
  });

  test('invalid standId returns NodeCliUsageError in CLI and DevStandError pin-invalid in policy store', async () => {
    const root = await tempRoot('dev-stands-invalid-id-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({ projectRoot });
    const future = new Date(Date.now() + 3_600_000).toISOString();

    for (const argv of [
      ['park', '../escape', '--profile', fixture.profileFile],
      ['wake', 'UPPERCASE', '--profile', fixture.profileFile],
      [
        'pin',
        'bad/id',
        '--until',
        future,
        '--reason',
        'test',
        '--profile',
        fixture.profileFile,
      ],
      ['unpin', '.leading-dot', '--profile', fixture.profileFile],
      ['extend', 'has space', '--profile', fixture.profileFile],
    ]) {
      await expect(
        runNodeDevStandCli(argv, { systemdUnitDir: fixture.unitDir }),
      ).rejects.toBeInstanceOf(NodeCliUsageError);
    }

    await expect(
      pinDevStand({
        standId: '../escape',
        until: future,
        reason: 'hold',
        setBy: 'operator',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      }),
    ).rejects.toMatchObject({ code: 'pin-invalid' });
    await expect(
      unpinDevStand({
        standId: 'BAD_ID',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      }),
    ).rejects.toMatchObject({ code: 'pin-invalid' });
    await expect(
      extendDevStand({
        standId: '.bad',
        seconds: 60,
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      }),
    ).rejects.toMatchObject({ code: 'pin-invalid' });
  });

  test('recoverable byte measurement failure transitions stand fail-closed to unknown', async () => {
    const root = await tempRoot('dev-stands-measure-fail-');
    const outside = path.join(root, 'outside');
    await mkdir(outside, { recursive: true });
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      lifecycle: { recoverablePaths: ['dist'] },
    });
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(projectRoot, 'src/index.ts'), oldTime, oldTime);
    await utimes(path.join(projectRoot, '.passport.json'), oldTime, oldTime);
    await symlink(outside, path.join(projectRoot, 'dist'));

    const observed = await readNodeDevStands({
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(observed.stands[0]?.activity.status).toBe('measured');
    expect(observed.stands[0]?.reclaimableBytes).toBeNull();
    expect(observed.stands[0]?.state).toBe('unknown');

    const swept = await sweepIdleDevStands({
      procRoot: NO_PROCESSES,
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(swept.actions[0]).toEqual({
      standId: 'demo-stand',
      action: 'skipped-unknown',
      detail: 'recoverable-path-symlink',
    });
  });

  test('parking in a real git repository keeps git status clean between rename and rm, across crash, and after sweep', async () => {
    const gitStatus = (repoDir: string) =>
      requireProcess(['git', '-C', repoDir, 'status', '--porcelain'], repoDir, {
        exact: true,
      });
    const initCommittedRepo = async (repoDir: string) => {
      await requireProcess(['git', '-C', repoDir, 'init', '-q'], repoDir);
      await requireProcess(
        ['git', '-C', repoDir, 'config', 'user.email', 'test@example.com'],
        repoDir,
      );
      await requireProcess(
        ['git', '-C', repoDir, 'config', 'user.name', 'Test User'],
        repoDir,
      );
      await writeFile(path.join(repoDir, '.gitignore'), 'node_modules/\n');
      await requireProcess(['git', '-C', repoDir, 'add', '.'], repoDir);
      await requireProcess(
        ['git', '-C', repoDir, 'commit', '-q', '-m', 'initial'],
        repoDir,
      );
    };

    const root = await tempRoot('dev-stands-git-clean-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      lifecycle: { recoverablePaths: ['node_modules', 'apps/web/node_modules'] },
    });
    await mkdir(path.join(projectRoot, 'apps/web/node_modules/nested'), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, 'apps/web/node_modules/nested/file.txt'),
      'nested-payload\n',
    );
    await initCommittedRepo(projectRoot);
    expect(await gitStatus(projectRoot)).toBe('');

    const canonicalProject = await realpath(projectRoot);
    const canonicalStateRoot = await realpath(fixture.stateRoot);
    const scopeKey = createHash('sha256')
      .update(canonicalProject)
      .digest('hex')
      .slice(0, 16);
    const expectedParkingDir = path.join(
      canonicalStateRoot,
      'dev-stands',
      'parking',
      scopeKey,
    );

    const observedDuringWindow: Array<{ stagedRealPath: string; status: string }> = [];
    const parked = await parkDevStand({
      procRoot: NO_PROCESSES,
      standId: 'demo-stand',
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
      treeProbes: {
        readEntryStat: async (targetPath) => {
          const stat = await lstat(targetPath);
          if (
            targetPath.includes(DEV_STAND_PARKING_PREFIX) &&
            path.basename(targetPath).startsWith(DEV_STAND_PARKING_PREFIX)
          ) {
            const stagedRealPath = await realpath(targetPath);
            observedDuringWindow.push({
              stagedRealPath,
              status: await gitStatus(projectRoot),
            });
            const rootEntries = await readdir(projectRoot);
            expect(
              rootEntries.some((entry) => entry.startsWith(DEV_STAND_PARKING_PREFIX)),
            ).toBe(false);
          }
          return stat;
        },
      },
    });
    expect(parked.state).toBe('cold');
    expect(observedDuringWindow).toHaveLength(2);
    for (const observation of observedDuringWindow) {
      expect(observation.status).toBe('');
      expect(
        observation.stagedRealPath.startsWith(`${expectedParkingDir}${path.sep}`),
      ).toBe(true);
      expect(
        observation.stagedRealPath.startsWith(`${canonicalProject}${path.sep}`),
      ).toBe(false);
    }
    expect(await gitStatus(projectRoot)).toBe('');
    expect(await Bun.file(expectedParkingDir).exists()).toBe(false);

    // Simulate an interrupted park (crash right between rename and rm): git status must stay empty
    // and the next sweepIdleDevStands must reclaim the staged tree outside the repository.
    await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
    await writeFile(
      path.join(projectRoot, 'node_modules/pkg/data.txt'),
      'crash-recovery-payload\n',
    );
    expect(await gitStatus(projectRoot)).toBe('');

    let crashedStagedRealPath = '';
    await expect(
      parkDevStand({
        procRoot: NO_PROCESSES,
        standId: 'demo-stand',
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
        roleOptions: fixture.roleOptions,
        treeProbes: {
          readEntryStat: async (targetPath) => {
            if (
              targetPath.includes(DEV_STAND_PARKING_PREFIX) &&
              path.basename(targetPath).startsWith(DEV_STAND_PARKING_PREFIX)
            ) {
              crashedStagedRealPath = await realpath(targetPath);
              expect(await gitStatus(projectRoot)).toBe('');
              throw new Error('simulated-park-crash-before-rm');
            }
            return await lstat(targetPath);
          },
        },
      }),
    ).rejects.toThrow('simulated-park-crash-before-rm');

    expect(crashedStagedRealPath.startsWith(`${expectedParkingDir}${path.sep}`)).toBe(
      true,
    );
    expect(
      await Bun.file(path.join(crashedStagedRealPath, 'pkg/data.txt')).exists(),
    ).toBe(true);
    expect(await Bun.file(path.join(projectRoot, 'node_modules')).exists()).toBe(false);
    expect(await gitStatus(projectRoot)).toBe('');

    const swept = await sweepIdleDevStands({
      procRoot: NO_PROCESSES,
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
      roleOptions: fixture.roleOptions,
    });
    expect(swept.actions).toEqual([
      {
        standId: 'demo-stand',
        action: 'already-cold',
        detail: expect.stringContaining('an interrupted park left behind'),
      },
    ]);
    expect(
      await Bun.file(path.join(crashedStagedRealPath, 'pkg/data.txt')).exists(),
    ).toBe(false);
    expect(await gitStatus(projectRoot)).toBe('');

    // Without stateRoot: a monorepo stand stages outside the outermost Git root, and when that
    // parent slot is blocked (e.g., pre-existing symlink/file) falls back cleanly to `.git/devkit-parking`.
    const monoBase = await tempRoot('dev-stands-git-fallbacks-');
    const monoRepo = path.join(monoBase, 'monorepo');
    const appDir = path.join(monoRepo, 'apps/web');
    await mkdir(path.join(appDir, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(appDir, 'index.ts'), 'export const app = 1;\n');
    await writeFile(path.join(appDir, 'node_modules/pkg/a.txt'), 'mono-payload\n');
    await initCommittedRepo(monoRepo);
    expect(await gitStatus(monoRepo)).toBe('');

    const canonicalApp = await realpath(appDir);
    const canonicalMonoRepo = await realpath(monoRepo);
    const canonicalMonoBase = await realpath(monoBase);
    const appScopeKey = createHash('sha256')
      .update(canonicalApp)
      .digest('hex')
      .slice(0, 16);
    const parentStageDir = path.join(
      canonicalMonoBase,
      `.devkit-parking-stage-${appScopeKey}`,
    );

    let tier2Staged = '';
    await removeRecoverablePaths(appDir, ['node_modules'], {
      readEntryStat: async (targetPath) => {
        const stat = await lstat(targetPath);
        if (
          targetPath.includes(DEV_STAND_PARKING_PREFIX) &&
          path.basename(targetPath).startsWith(DEV_STAND_PARKING_PREFIX)
        ) {
          tier2Staged = await realpath(targetPath);
          expect(await gitStatus(monoRepo)).toBe('');
        }
        return stat;
      },
    });
    expect(tier2Staged.startsWith(`${parentStageDir}${path.sep}`)).toBe(true);
    expect(tier2Staged.startsWith(`${canonicalMonoRepo}${path.sep}`)).toBe(false);
    expect(await Bun.file(parentStageDir).exists()).toBe(false);
    expect(await gitStatus(monoRepo)).toBe('');

    // Block the parent staging slot with a regular file so staging must fall through to `.git/devkit-parking`.
    await writeFile(parentStageDir, 'occupied\n');
    await mkdir(path.join(appDir, 'node_modules/pkg'), { recursive: true });
    await writeFile(path.join(appDir, 'node_modules/pkg/b.txt'), 'gitdir-payload\n');
    const gitParkingDir = path.join(
      canonicalMonoRepo,
      '.git',
      'devkit-parking',
      appScopeKey,
    );

    let tier3Staged = '';
    await expect(
      removeRecoverablePaths(appDir, ['node_modules'], {
        readEntryStat: async (targetPath) => {
          if (
            targetPath.includes(DEV_STAND_PARKING_PREFIX) &&
            path.basename(targetPath).startsWith(DEV_STAND_PARKING_PREFIX)
          ) {
            tier3Staged = await realpath(targetPath);
            expect(await gitStatus(monoRepo)).toBe('');
            throw new Error('simulated-tier3-crash');
          }
          return await lstat(targetPath);
        },
      }),
    ).rejects.toThrow('simulated-tier3-crash');
    expect(tier3Staged.startsWith(`${gitParkingDir}${path.sep}`)).toBe(true);
    expect(await gitStatus(monoRepo)).toBe('');

    const reclaimed = await removeParkingLeftovers(appDir, ['node_modules']);
    expect(reclaimed).toBeGreaterThan(0);
    expect(await Bun.file(path.join(tier3Staged, 'pkg/b.txt')).exists()).toBe(false);
    expect(
      await Bun.file(path.join(canonicalMonoRepo, '.git/devkit-parking')).exists(),
    ).toBe(false);
    expect(await gitStatus(monoRepo)).toBe('');
  });
});
