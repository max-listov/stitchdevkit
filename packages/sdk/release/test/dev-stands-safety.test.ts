import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runNodeDevStandCli } from '../src/node/dev-stands/cli.ts';
import { DevStandError } from '../src/node/dev-stands/errors.ts';
import {
  parkDevStand,
  sweepIdleDevStands,
  wakeDevStand,
} from '../src/node/dev-stands/park-wake.ts';
import {
  extendDevStand,
  pinDevStand,
  readNodeDevStandsPolicy,
  unpinDevStand,
} from '../src/node/dev-stands/policy-store.ts';
import { readNodeDevStands } from '../src/node/dev-stands/read.ts';
import { validateRecoverablePath } from '../src/node/dev-stands/recoverable-path-validation.ts';
import { NodeCliUsageError } from '../src/node/release/cli-arguments.ts';
import { admitRun } from '../src/run/admission.ts';
import { recordPidfileInstance } from './fixtures/recorded-pidfile-role.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

async function createNodeFixture(input: {
  policy: unknown;
  projectRoot?: string;
}): Promise<{
  root: string;
  profileFile: string;
  policyFile: string;
  stateRoot: string;
  projectRoot: string;
}> {
  const root = await tempRoot('dev-stands-safety-');
  const etcDir = path.join(root, 'etc');
  const stateRoot = path.join(root, 'state');
  const projectRoot = input.projectRoot ?? path.join(root, 'demo-stand');
  await mkdir(etcDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await mkdir(path.join(projectRoot, 'node_modules/pkg'), { recursive: true });
  await writeFile(path.join(projectRoot, 'src/index.ts'), 'export const ok = true;\n');
  await writeFile(
    path.join(projectRoot, 'node_modules/pkg/data.txt'),
    'reclaimable payload\n',
  );
  const profileFile = path.join(etcDir, 'apps-profile.json');
  const policyFile = path.join(etcDir, 'dev-stands.json');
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
  await writeFile(policyFile, `${JSON.stringify(input.policy, null, 2)}\n`);
  return { root, profileFile, policyFile, stateRoot, projectRoot };
}

function basePolicy(
  projectRoot: string,
  overrides: Record<string, unknown> = {},
  standOverrides: Record<string, unknown> = {},
) {
  return {
    schema: 'node-dev-stands-policy/v1',
    autoPark: { enabled: true, defaultIdleAfterSeconds: 60 },
    stands: [
      {
        id: 'demo-stand',
        projectId: 'example-service',
        projectRoot,
        permanent: false,
        recoverablePaths: ['node_modules'],
        roles: [],
        ...standOverrides,
      },
    ],
    ...overrides,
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

    // A forbidden path alongside a valid recoverable path is refused at policy parse time with zero deletions.
    const root = await tempRoot('dev-stands-atomic-refusal-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      policy: basePolicy(projectRoot, {}, { recoverablePaths: ['node_modules', '.env'] }),
    });
    await writeFile(path.join(fixture.projectRoot, '.env'), 'SECRET=keep\n');
    await expect(
      parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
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
      policy: basePolicy(p1, {}, { recoverablePaths: ['dist'] }),
    });
    await symlink(outside, path.join(p1, 'dist'));
    await expect(
      parkDevStand({ standId: 'demo-stand', profileFile: f1.profileFile }),
    ).rejects.toMatchObject({ code: 'recoverable-path-symlink' });
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious\n');

    // 2) Intermediate symlink
    const p2 = path.join(root, 'stand-mid-link');
    const f2 = await createNodeFixture({
      projectRoot: p2,
      policy: basePolicy(p2, {}, { recoverablePaths: ['apps/web/node_modules'] }),
    });
    await mkdir(path.join(p2, 'apps'), { recursive: true });
    await symlink(outside, path.join(p2, 'apps/web'));
    await expect(
      parkDevStand({ standId: 'demo-stand', profileFile: f2.profileFile }),
    ).rejects.toMatchObject({ code: 'recoverable-path-symlink' });
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious\n');

    // 3) Symlinked projectRoot
    const realProject = path.join(root, 'real-project');
    await mkdir(path.join(realProject, 'src'), { recursive: true });
    await writeFile(path.join(realProject, 'src/a.ts'), 'export const a = 1;\n');
    const linkedProject = path.join(root, 'linked-project');
    await symlink(realProject, linkedProject);
    const f3Root = await tempRoot('dev-stands-root-link-');
    await mkdir(path.join(f3Root, 'etc'), { recursive: true });
    await mkdir(path.join(f3Root, 'state'), { recursive: true });
    const f3Profile = path.join(f3Root, 'etc/apps-profile.json');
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
      path.join(f3Root, 'etc/dev-stands.json'),
      `${JSON.stringify(basePolicy(linkedProject))}\n`,
    );
    const read = await readNodeDevStands({ profileFile: f3Profile });
    expect(read.stands[0]?.state).toBe('unknown');
    await expect(
      parkDevStand({ standId: 'demo-stand', profileFile: f3Profile }),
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
    const [d1, d2, d3, d4] = await Promise.all([
      mkStand('flag-perm'),
      mkStand('list-perm'),
      mkStand('infra-devkit'),
      mkStand('infra-wire'),
    ]);
    const policy = {
      schema: 'node-dev-stands-policy/v1',
      autoPark: { enabled: true, defaultIdleAfterSeconds: 1 },
      permanentServices: {
        projects: ['protected-project'],
        units: ['db-primary'],
        processes: ['core-relay'],
      },
      stands: [
        {
          id: 'perm-flag',
          projectId: 'example-a',
          projectRoot: d1,
          permanent: true,
          recoverablePaths: ['node_modules'],
          roles: [],
        },
        {
          id: 'perm-project',
          projectId: 'protected-project',
          projectRoot: d2,
          permanent: false,
          recoverablePaths: ['node_modules'],
          roles: [],
        },
        {
          id: 'stitchdevkit-agent',
          projectId: 'agent',
          projectRoot: d3,
          permanent: false,
          recoverablePaths: ['node_modules'],
          roles: [{ kind: 'systemd', id: 'db', unit: 'db-primary.service' }],
        },
        {
          id: 'wire-stand',
          projectId: 'example-d',
          projectRoot: d4,
          permanent: false,
          recoverablePaths: ['node_modules'],
          roles: [{ kind: 'systemd', id: 'wire', unit: 'stitchwire-node.service' }],
        },
      ],
    };
    const fixture = await createNodeFixture({ policy, projectRoot: d1 });
    for (const id of ['perm-flag', 'perm-project', 'stitchdevkit-agent', 'wire-stand']) {
      await expect(
        parkDevStand({ standId: id, profileFile: fixture.profileFile }),
      ).rejects.toMatchObject({ code: 'stand-permanent' });
    }
    const swept = await sweepIdleDevStands({
      profileFile: fixture.profileFile,
      now: () => new Date(Date.now() + 3_600_000),
    });
    expect(swept.actions.every((entry) => entry.action === 'skipped-permanent')).toBe(
      true,
    );
  });

  test('active run admission blocks park and unreadable admissions fail closed', async () => {
    const root = await tempRoot('dev-stands-admissions-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      policy: basePolicy(projectRoot),
    });
    const admitted = await admitRun({
      stateRoot: fixture.stateRoot,
      concurrentRuns: 2,
      label: 'active-test-run',
    });
    expect(admitted.status).toBe('admitted');
    if (admitted.status !== 'admitted') throw new Error('expected admitted run');
    try {
      await expect(
        parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
      ).rejects.toMatchObject({ code: 'stand-active-run' });
      expect(
        await Bun.file(
          path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
        ).exists(),
      ).toBe(true);
    } finally {
      await admitted.release();
    }

    // Corrupt run-admissions.json -> fail-closed: activity unavailable, state unknown, park refused.
    await writeFile(
      path.join(fixture.stateRoot, 'run-admissions.json'),
      '{not-valid-json',
    );
    const observed = await readNodeDevStands({ profileFile: fixture.profileFile });
    expect(observed.stands[0]?.activity.status).toBe('unavailable');
    expect(observed.stands[0]?.state).toBe('unknown');
    await expect(
      parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
    ).rejects.toMatchObject({ code: 'activity-unavailable' });
    const swept = await sweepIdleDevStands({
      profileFile: fixture.profileFile,
      now: () => new Date(Date.now() + 3_600_000),
    });
    expect(swept.actions[0]?.action).toBe('skipped-unknown');
  });

  test('non-quiescent or unreadable role aborts park before deleting a single file', async () => {
    const root = await tempRoot('dev-stands-quiescence-');
    const projectRoot = path.join(root, 'demo-stand');
    const pidFile = path.join(root, 'stubborn.pid');
    const fixture = await createNodeFixture({
      projectRoot,
      policy: basePolicy(
        projectRoot,
        {},
        {
          roles: [
            {
              kind: 'pidfile',
              id: 'stubborn-worker',
              pidFile,
              startArgv: ['true'],
              stopTimeoutMs: 250,
              forceKillOnTimeout: false,
            },
          ],
        },
      ),
    });
    const readyFile = path.join(root, 'stubborn.ready');
    const child = spawnUnderTest(
      [
        process.execPath,
        '-e',
        `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, "ready"); setInterval(() => {}, 1000);`,
      ],
      { cwd: root },
    );
    try {
      await until(() => Bun.file(readyFile).exists());
      await writeFile(pidFile, `${child.pid}\n`);
      /* A living process nobody recorded is not the role: park refuses it and removes nothing. */
      const unrecorded = await readNodeDevStands({ profileFile: fixture.profileFile });
      expect(unrecorded.stands[0]?.roles[0]?.status).toBe('unknown');
      await expect(
        parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
      ).rejects.toMatchObject({ code: 'role-stop-failed' });
      expect(
        await Bun.file(
          path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
        ).exists(),
      ).toBe(true);
      /* The record a start through the stand writes beside the PID file. */
      await recordPidfileInstance(pidFile, child.pid);
      await until(async () => {
        const snap = await readNodeDevStands({ profileFile: fixture.profileFile });
        return snap.stands[0]?.roles[0]?.status === 'running';
      });
      await expect(
        parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
      ).rejects.toMatchObject({ code: 'role-quiescence-timeout' });
      expect(
        await Bun.file(
          path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
        ).exists(),
      ).toBe(true);
    } finally {
      await stopProcessGroup(child);
    }

    // Unreadable pidfile -> role-stop-failed, zero deletions.
    await writeFile(pidFile, '999999\n');
    await chmod(pidFile, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        await expect(
          parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
        ).rejects.toMatchObject({ code: 'role-stop-failed' });
      }
      // Malformed pidfile works regardless of uid (including root).
      await chmod(pidFile, 0o600);
      await writeFile(pidFile, 'not-a-pid\n');
      await expect(
        parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
      ).rejects.toMatchObject({ code: 'role-stop-failed' });
      expect(
        await Bun.file(
          path.join(fixture.projectRoot, 'node_modules/pkg/data.txt'),
        ).exists(),
      ).toBe(true);
    } finally {
      await chmod(pidFile, 0o600);
    }
  });

  test('corrupt dev-stands.json and corrupt state.json fail closed and never overwrite corrupt state', async () => {
    const root = await tempRoot('dev-stands-corrupt-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      policy: basePolicy(projectRoot),
    });
    const stateFile = path.join(fixture.stateRoot, 'dev-stands/state.json');
    await mkdir(path.dirname(stateFile), { recursive: true });
    const corruptBytes = '{"schema":"node-dev-stands-state/v1","stands":BROKEN';
    await writeFile(stateFile, corruptBytes);

    await expect(
      readNodeDevStands({ profileFile: fixture.profileFile }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    await expect(
      parkDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    await expect(
      wakeDevStand({ standId: 'demo-stand', profileFile: fixture.profileFile }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    await expect(
      pinDevStand({
        standId: 'demo-stand',
        until: new Date(Date.now() + 3_600_000).toISOString(),
        reason: 'hold',
        setBy: 'operator',
        profileFile: fixture.profileFile,
      }),
    ).rejects.toMatchObject({ code: 'state-unreadable' });
    expect(await readFile(stateFile, 'utf8')).toBe(corruptBytes);

    // Corrupt policy file fails closed too.
    await writeFile(fixture.policyFile, '{"schema":"wrong/v9"}\n');
    await expect(readNodeDevStandsPolicy(fixture.profileFile)).rejects.toMatchObject({
      code: 'policy-unreadable',
    });
  });

  test('leftover .devkit-parking-* directories are ignored by activity scan and cleaned up by park', async () => {
    const root = await tempRoot('dev-stands-leftover-parking-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      policy: basePolicy(projectRoot),
    });
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(projectRoot, 'src/index.ts'), oldTime, oldTime);

    const leftoverDir = path.join(projectRoot, '.devkit-parking-abandoned-1234');
    await mkdir(path.join(leftoverDir, 'sub'), { recursive: true });
    await writeFile(path.join(leftoverDir, 'sub/stale.bin'), 'leftover-data\n');

    const observed = await readNodeDevStands({ profileFile: fixture.profileFile });
    expect(observed.stands[0]?.activity.status).toBe('measured');
    expect(observed.stands[0]?.activity.sourceFileCount).toBe(1);
    expect(observed.stands[0]?.state).toBe('idle');

    const parked = await parkDevStand({
      standId: 'demo-stand',
      profileFile: fixture.profileFile,
    });
    expect(parked.state).toBe('cold');
    expect(await Bun.file(path.join(leftoverDir, 'sub/stale.bin')).exists()).toBe(false);
    expect(await Bun.file(leftoverDir).exists()).toBe(false);

    /* A cold stand is never parked again: what a killed park left in it goes with the sweep. */
    const lateLeftover = path.join(projectRoot, '.devkit-parking-killed-5678');
    await mkdir(lateLeftover, { recursive: true });
    await writeFile(path.join(lateLeftover, 'stale.bin'), 'leftover-data\n');
    const swept = await sweepIdleDevStands({ profileFile: fixture.profileFile });
    expect(swept.actions).toEqual([
      {
        standId: 'demo-stand',
        action: 'already-cold',
        detail: expect.stringContaining('an interrupted park left behind'),
      },
    ]);
    expect(await Bun.file(path.join(lateLeftover, 'stale.bin')).exists()).toBe(false);
    expect(
      (await sweepIdleDevStands({ profileFile: fixture.profileFile })).actions,
    ).toEqual([{ standId: 'demo-stand', action: 'already-cold' }]);
  });

  test('invalid standId returns NodeCliUsageError in CLI and DevStandError pin-invalid in policy store', async () => {
    const root = await tempRoot('dev-stands-invalid-id-');
    const projectRoot = path.join(root, 'demo-stand');
    const fixture = await createNodeFixture({
      projectRoot,
      policy: basePolicy(projectRoot),
    });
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
      await expect(runNodeDevStandCli(argv)).rejects.toBeInstanceOf(NodeCliUsageError);
    }

    await expect(
      pinDevStand({
        standId: '../escape',
        until: future,
        reason: 'hold',
        setBy: 'operator',
        profileFile: fixture.profileFile,
      }),
    ).rejects.toMatchObject({ code: 'pin-invalid' });
    await expect(
      unpinDevStand({
        standId: 'BAD_ID',
        profileFile: fixture.profileFile,
      }),
    ).rejects.toMatchObject({ code: 'pin-invalid' });
    await expect(
      extendDevStand({
        standId: '.bad',
        seconds: 60,
        profileFile: fixture.profileFile,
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
      policy: basePolicy(projectRoot, {}, { recoverablePaths: ['dist'] }),
    });
    const oldTime = new Date(Date.now() - 3_600_000);
    await utimes(path.join(projectRoot, 'src/index.ts'), oldTime, oldTime);
    await symlink(outside, path.join(projectRoot, 'dist'));

    const observed = await readNodeDevStands({ profileFile: fixture.profileFile });
    expect(observed.stands[0]?.activity.status).toBe('measured');
    expect(observed.stands[0]?.reclaimableBytes).toBeNull();
    expect(observed.stands[0]?.state).toBe('unknown');

    const swept = await sweepIdleDevStands({ profileFile: fixture.profileFile });
    expect(swept.actions[0]).toEqual({
      standId: 'demo-stand',
      action: 'skipped-unknown',
      detail: 'recoverable-path-symlink',
    });
  });
});
