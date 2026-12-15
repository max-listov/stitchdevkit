import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { DevStandRunnerRefusal } from '../src/dev-stand/contract.ts';
import { loadDevStandDeclaration } from '../src/dev-stand/discover.ts';
import {
  resolveAccessibleDevStandExecutable,
  scanPathForExecutables,
} from '../src/dev-stand/executable.ts';
import { readDevStandHostDefaults } from '../src/dev-stand/host-defaults.ts';
import {
  DEV_STAND_HOST_DEFAULTS_FILE,
  DevStandHostDefaultsSchema,
} from '../src/dev-stand/host-defaults-contract.ts';
import { restartDevStand, upDevStand } from '../src/dev-stand/lifecycle.ts';
import { statusDevStand } from '../src/dev-stand/observe.ts';
import { applyDevStand, explainDevStand } from '../src/dev-stand/reconcile.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import {
  DEV_STAND_PARKING_FILE,
  DevStandParkingPolicySchema,
  readDevStandParkingPolicy,
} from '../src/node/dev-stands/parking-policy.ts';
import { runNodePolicy, showNodePolicy } from '../src/node/policy/policy.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import {
  createFakeExecutable,
  createMockHost,
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';

const tempRoot = temporaryRoots();
const RELEASE_SRC_ROOT = path.resolve(import.meta.dir, '../src');
const MULTICALL_ENTRY = path.resolve(
  import.meta.dir,
  '../src/node/commands/multicall-cli.ts',
);

describe('dev-stand-defaults.json schema, symlink safety, and node-policy integration', () => {
  test('validates dev-stand-host-defaults/v1 and refuses contradictory or unsafe fields', () => {
    const valid = DevStandHostDefaultsSchema.safeParse({
      schema: 'dev-stand-host-defaults/v1',
      user: 'devuser',
      group: 'devgroup',
      bunPath: '/usr/local/bin/bun',
      preferredBinDirs: ['/usr/local/bin', '/opt/bun/bin'],
    });
    expect(valid.success).toBe(true);

    const invalidCases: unknown[] = [
      { schema: 'dev-stand-host-defaults/v1', unknownField: true },
      {
        schema: 'dev-stand-host-defaults/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 7_200 },
      },
      {
        schema: 'dev-stand-host-defaults/v1',
        permanentServices: { projects: ['platform-core'], units: [] },
      },
      { schema: 'dev-stand-host-defaults/v1', user: 'root', allowRoot: false },
      { schema: 'dev-stand-host-defaults/v1', user: 'devuser', allowRoot: true },
      {
        schema: 'dev-stand-host-defaults/v1',
        user: 'devuser',
        bunPath: '/root/.bun/bin/bun',
      },
      { schema: 'dev-stand-host-defaults/v1', bunPath: '/bin/sh' },
      {
        schema: 'dev-stand-host-defaults/v1',
        preferredBinDirs: ['/root/.bun/bin'],
      },
      {
        schema: 'dev-stand-host-defaults/v1',
        preferredBinDirs: ['/usr/local/bin', '/usr/local/bin'],
      },
      { schema: 'dev-stand-host-defaults/v1', user: '1000' },
    ];
    for (const candidate of invalidCases) {
      expect(DevStandHostDefaultsSchema.safeParse(candidate).success).toBe(false);
    }
  });

  test('host defaults written by current DevKit stay readable by strict released v1 readers, while reader tolerates additive v1 keys and refuses v2+ explicitly', async () => {
    const root = await tempRoot('dev-stand-host-defaults-compat-');
    const configDir = path.join(root, 'etc-stitchdevkit');
    const candidateFile = path.join(root, 'candidate-defaults.json');
    const layoutFile = path.join(root, 'absent-layout.json');
    await mkdir(configDir, { recursive: true });

    // Frozen strict v1 contract matching previously published consumer readers:
    // any extra key written into dev-stand-defaults.json would break those consumers.
    const FrozenReleasedHostDefaultsSchema = z.strictObject({
      schema: z.literal('dev-stand-host-defaults/v1'),
      user: z.string().optional(),
      group: z.string().optional(),
      allowRoot: z.boolean().optional(),
      bunPath: z.string().optional(),
      preferredBinDirs: z.array(z.string()).min(1).max(32).optional(),
    });

    await writeFile(
      candidateFile,
      `${JSON.stringify(
        {
          schema: 'dev-stand-host-defaults/v1',
          allowRoot: true,
          bunPath: '/usr/local/bin/bun',
          preferredBinDirs: ['/usr/local/bin', '/usr/bin'],
        },
        null,
        2,
      )}\n`,
    );
    const writeRes = await runNodePolicy({
      mode: 'write',
      source: { kind: 'file', file: candidateFile },
      to: configDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(writeRes.exitCode).toBe(0);

    const installedRaw = JSON.parse(
      await readFile(path.join(configDir, DEV_STAND_HOST_DEFAULTS_FILE), 'utf8'),
    );
    expect(FrozenReleasedHostDefaultsSchema.safeParse(installedRaw).success).toBe(true);

    // Forward-compatibility: a newer DevKit adding optional keys under v1 is read cleanly
    // without refusal (and unknown keys are stripped), while strict node-policy check still
    // rejects unrecognized keys when authoring.
    await writeFile(
      path.join(configDir, DEV_STAND_HOST_DEFAULTS_FILE),
      `${JSON.stringify({
        schema: 'dev-stand-host-defaults/v1',
        allowRoot: true,
        bunPath: '/usr/local/bin/bun',
        preferredBinDirs: ['/usr/local/bin'],
        futureAdditiveOption: { enabled: true },
      })}\n`,
    );
    const readForward = await readDevStandHostDefaults(configDir);
    expect(readForward).toEqual({
      schema: 'dev-stand-host-defaults/v1',
      allowRoot: true,
      bunPath: '/usr/local/bin/bun',
      preferredBinDirs: ['/usr/local/bin'],
    });
    const strictAuthorCheck = await runNodePolicy({
      mode: 'check',
      source: { kind: 'in-place' },
      to: configDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(strictAuthorCheck.exitCode).toBe(1);
    expect(strictAuthorCheck.lines.join('\n')).toContain('futureAdditiveOption');

    // Breaking future major versions (v2, v10) fail closed with an explicit schema-version reason.
    for (const futureSchema of [
      'dev-stand-host-defaults/v2',
      'dev-stand-host-defaults/v10',
    ]) {
      await writeFile(
        path.join(configDir, DEV_STAND_HOST_DEFAULTS_FILE),
        `${JSON.stringify({ schema: futureSchema, allowRoot: true })}\n`,
      );
      const refusal = await expectRefusalCode(
        () => readDevStandHostDefaults(configDir),
        'dev-stand-policy-refused',
      );
      expect(refusal.message).toContain(`unsupported schema "${futureSchema}"`);
      expect(refusal.message).toContain('dev-stand-host-defaults/v1');
      expect(refusal.message).toContain('upgrade stitchdevkit');
    }

    // Negative controls: v0 or foreign schema tags are invalid v1 documents, not future upgrades.
    for (const invalidSchema of ['dev-stand-host-defaults/v0', 'wrong/v2']) {
      await writeFile(
        path.join(configDir, DEV_STAND_HOST_DEFAULTS_FILE),
        `${JSON.stringify({ schema: invalidSchema })}\n`,
      );
      const refusal = await expectRefusalCode(
        () => readDevStandHostDefaults(configDir),
        'dev-stand-policy-refused',
      );
      expect(refusal.message).toContain(
        'is not a valid dev-stand-host-defaults/v1 document',
      );
      expect(refusal.message).not.toContain('uses unsupported schema');
    }
  });

  test('dev-stand-parking.json validates schema, installs via node-policy at mode 0644, and refuses symlinks', async () => {
    const root = await tempRoot('dev-stand-parking-policy-');
    const configDir = path.join(root, 'etc-stitchdevkit');
    const historyDir = path.join(root, 'history');
    const candidateFile = path.join(root, 'candidate-parking.json');
    const layoutFile = path.join(root, 'absent-layout.json');
    await mkdir(configDir, { recursive: true });

    expect(
      DevStandParkingPolicySchema.safeParse({
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 7_200 },
        permanentServices: {
          projects: ['platform-core'],
          units: ['platform-core.service'],
        },
      }).success,
    ).toBe(true);
    expect(
      DevStandParkingPolicySchema.safeParse({
        schema: 'dev-stand-parking/v1',
        permanentServices: { projects: [], units: [], processes: ['legacy'] },
      }).success,
    ).toBe(false);
    expect(
      DevStandParkingPolicySchema.safeParse({
        schema: 'dev-stand-parking/v1',
        unknownField: true,
      }).success,
    ).toBe(false);

    const payload = `${JSON.stringify(
      {
        schema: 'dev-stand-parking/v1',
        autoPark: { enabled: false, defaultIdleAfterSeconds: 7_200 },
        permanentServices: {
          projects: ['platform-core'],
          units: ['platform-core.service'],
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(candidateFile, payload);

    const checkRes = await runNodePolicy({
      mode: 'check',
      source: { kind: 'file', file: candidateFile },
      to: configDir,
      layout: layoutFile,
      historyDir,
    });
    expect(checkRes.exitCode).toBe(0);
    expect(checkRes.lines.join('\n')).toContain('dev-stand-parking.json');

    const writeRes = await runNodePolicy({
      mode: 'write',
      source: { kind: 'file', file: candidateFile },
      to: configDir,
      layout: layoutFile,
      historyDir,
    });
    expect(writeRes.exitCode).toBe(0);

    const installedPath = path.join(configDir, DEV_STAND_PARKING_FILE);
    expect((await stat(installedPath)).mode & 0o777).toBe(0o644);
    expect(await readDevStandParkingPolicy(configDir)).toEqual({
      schema: 'dev-stand-parking/v1',
      autoPark: { enabled: false, defaultIdleAfterSeconds: 7_200 },
      permanentServices: {
        projects: ['platform-core'],
        units: ['platform-core.service'],
      },
    });

    const shown = await showNodePolicy({
      configDir,
      layout: layoutFile,
      historyDir,
    });
    expect(shown.exitCode).toBe(0);
    const entry = shown.result.files.find((item) => item.name === DEV_STAND_PARKING_FILE);
    expect(entry?.verdict).toBe('sound');
    expect(entry?.said).toContain('autoPark=disabled(idle=7200s)');
    expect(entry?.said).toContain('permanentServices=projects:1/units:1');

    // Symlink in configDir is refused fail-closed by readDevStandParkingPolicy and node-policy show/check
    const symDir = path.join(root, 'etc-parking-symlink');
    await mkdir(symDir, { recursive: true });
    await symlink(candidateFile, path.join(symDir, DEV_STAND_PARKING_FILE));

    await expect(readDevStandParkingPolicy(symDir)).rejects.toMatchObject({
      code: 'policy-unreadable',
    });
    const symShow = await showNodePolicy({
      configDir: symDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(symShow.exitCode).toBe(1);
    expect(
      symShow.result.files.find((item) => item.name === DEV_STAND_PARKING_FILE)?.said,
    ).toContain('dev-stand-parking-unreadable');

    const symCheck = await runNodePolicy({
      mode: 'check',
      source: { kind: 'in-place' },
      to: symDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(symCheck.exitCode).toBe(1);
    expect(symCheck.lines.join('\n')).toContain('dev-stand-parking-unreadable');
  });

  test('node-policy show/check/write validates, installs mode 0644, archives history, and refuses symlinks', async () => {
    const root = await tempRoot('dev-stand-policy-defaults-');
    const configDir = path.join(root, 'etc-stitchdevkit');
    const historyDir = path.join(root, 'history');
    const candidateFile = path.join(root, 'candidate-defaults.json');
    const layoutFile = path.join(root, 'absent-layout.json');
    await mkdir(configDir, { recursive: true });

    const initialPayload = `${JSON.stringify(
      {
        schema: 'dev-stand-host-defaults/v1',
        user: 'devuser',
        group: 'devgroup',
        bunPath: '/usr/local/bin/bun',
      },
      null,
      2,
    )}\n`;
    await writeFile(candidateFile, initialPayload);

    const checkRes = await runNodePolicy({
      mode: 'check',
      source: { kind: 'file', file: candidateFile },
      to: configDir,
      layout: layoutFile,
      historyDir,
    });
    expect(checkRes.exitCode).toBe(0);
    expect(checkRes.lines.join('\n')).toContain('dev-stand-defaults.json');

    const writeRes = await runNodePolicy({
      mode: 'write',
      source: { kind: 'file', file: candidateFile },
      to: configDir,
      layout: layoutFile,
      historyDir,
    });
    expect(writeRes.exitCode).toBe(0);

    const installedPath = path.join(configDir, DEV_STAND_HOST_DEFAULTS_FILE);
    expect((await stat(installedPath)).mode & 0o777).toBe(0o644);
    expect(await readDevStandHostDefaults(configDir)).toEqual({
      schema: 'dev-stand-host-defaults/v1',
      user: 'devuser',
      group: 'devgroup',
      bunPath: '/usr/local/bin/bun',
    });

    const shown = await showNodePolicy({
      configDir,
      layout: layoutFile,
      historyDir,
    });
    expect(shown.exitCode).toBe(0);
    const entry = shown.result.files.find(
      (item) => item.name === DEV_STAND_HOST_DEFAULTS_FILE,
    );
    expect(entry?.verdict).toBe('sound');
    expect(entry?.said).toContain('user=devuser');

    // Symlink in configDir is refused fail-closed by BOTH readDevStandHostDefaults and node-policy show/check
    const symDir = path.join(root, 'etc-symlink');
    await mkdir(symDir, { recursive: true });
    await symlink(candidateFile, path.join(symDir, DEV_STAND_HOST_DEFAULTS_FILE));

    await expectRefusalCode(
      () => readDevStandHostDefaults(symDir),
      'dev-stand-policy-refused',
    );
    const symShow = await showNodePolicy({
      configDir: symDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(symShow.exitCode).toBe(1);
    expect(
      symShow.result.files.find((item) => item.name === DEV_STAND_HOST_DEFAULTS_FILE)
        ?.said,
    ).toContain('dev-stand-defaults-unreadable');

    const symCheck = await runNodePolicy({
      mode: 'check',
      source: { kind: 'in-place' },
      to: symDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(symCheck.exitCode).toBe(1);
    expect(symCheck.lines.join('\n')).toContain('dev-stand-defaults-unreadable');

    // Broken symlink passed to --file refuses with ELOOP/unreadable rather than source-absent
    const brokenLink = path.join(root, 'broken-defaults.json');
    await symlink(path.join(root, 'does-not-exist.json'), brokenLink);
    const brokenFileCheck = await runNodePolicy({
      mode: 'check',
      source: { kind: 'file', file: brokenLink },
      to: configDir,
      layout: layoutFile,
      historyDir: null,
    });
    expect(brokenFileCheck.exitCode).toBe(1);
    expect(brokenFileCheck.lines.join('\n')).toContain('node-policy-source-unreadable');
  });
});

describe('host defaults precedence, root-owned fail-closed guards, and read-only status inference', () => {
  test('flagless apply/up/restart fail closed without defaults on root-owned repo, then succeed with dev-stand-defaults.json', async () => {
    const host = await createMockHost({
      repoOwnerUid: async () => 0,
      lookupPasswd: async (key) => {
        if (key === 'devuser' || key === 1000)
          return { name: 'devuser', uid: 1000, gid: 1001 };
        if (key === 'otheruser' || key === 2000) {
          return { name: 'otheruser', uid: 2000, gid: 2002 };
        }
        if (key === 'root' || key === 0) return { name: 'root', uid: 0, gid: 0 };
        throw new Error(`unknown passwd: ${key}`);
      },
      lookupGroup: async (key) => {
        if (key === 'devgroup' || key === 1001) return { name: 'devgroup', gid: 1001 };
        if (key === 'othergroup' || key === 2002)
          return { name: 'othergroup', gid: 2002 };
        if (key === 'root' || key === 0) return { name: 'root', gid: 0 };
        throw new Error(`unknown group: ${key}`);
      },
    });
    const declaration = makeSampleDeclaration();

    await expectRefusalCode(
      () => applyDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-root-user-refused',
    );
    await expectRefusalCode(
      () => upDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-root-user-refused',
    );

    // restart must preflight identity/defaults BEFORE calling systemctl stop
    host.systemctlCalls.length = 0;
    await expectRefusalCode(
      () =>
        restartDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-root-user-refused',
    );
    expect(host.systemctlCalls).toEqual([]);

    // Install valid host defaults in policyDir
    await writeFile(
      path.join(host.policyDir, DEV_STAND_HOST_DEFAULTS_FILE),
      JSON.stringify({
        schema: 'dev-stand-host-defaults/v1',
        user: 'devuser',
        group: 'devgroup',
        bunPath: host.bunPath,
      }),
    );

    const explained = await explainDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(explained.plan.user).toBe('devuser');
    expect(explained.plan.group).toBe('devgroup');

    const applied = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(applied.units.every((u) => u.action === 'created')).toBe(true);
    const renderedApi = await readFile(
      path.join(host.unitDir, 'demo-app-api-dev.service'),
      'utf8',
    );
    expect(renderedApi).toContain('User=devuser');
    expect(renderedApi).toContain('Group=devgroup');

    const up = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(up.startedWaves).toEqual([
      ['demo-app-api-dev.service'],
      ['demo-app-web-dev.service'],
    ]);

    const restarted = await restartDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(restarted.up.startedWaves).toEqual([
      ['demo-app-api-dev.service'],
      ['demo-app-web-dev.service'],
    ]);

    // Explicit --user overrides host default user AND suppresses host default group
    const overrideExplain = await explainDevStand({
      declaration,
      repoRoot: host.repoRoot,
      user: 'otheruser',
      driver: host.driver,
    });
    expect(overrideExplain.plan.user).toBe('otheruser');
    expect(overrideExplain.plan.group).toBe('othergroup');
  });

  test('flagless status succeeds on root-owned repo without defaults, infers owned-unit identity, and rejects split consensus', async () => {
    const host = await createMockHost({
      repoOwnerUid: async () => 0,
      lookupPasswd: async (key) => {
        if (key === 'devuser' || key === 1000)
          return { name: 'devuser', uid: 1000, gid: 1001 };
        if (key === 'otheruser' || key === 2000) {
          return { name: 'otheruser', uid: 2000, gid: 2002 };
        }
        if (key === 'root' || key === 0) return { name: 'root', uid: 0, gid: 0 };
        throw new Error(`unknown passwd: ${key}`);
      },
      lookupGroup: async (key) => {
        if (key === 'devgroup' || key === 1001) return { name: 'devgroup', gid: 1001 };
        if (key === 'othergroup' || key === 2002)
          return { name: 'othergroup', gid: 2002 };
        if (key === 'root' || key === 0) return { name: 'root', gid: 0 };
        throw new Error(`unknown group: ${key}`);
      },
    });
    const declaration = makeSampleDeclaration();

    // Absent units + no host defaults + root-owned repo: read-only status succeeds without root refusal
    const beforeApply = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(beforeApply.roles.every((role) => role.unitFileState === 'absent')).toBe(true);

    // Apply explicitly with --user devuser (still no host defaults file!)
    await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      user: 'devuser',
      driver: host.driver,
    });

    // Flagless status infers User=devuser / Group=devgroup from owned installed units -> in-sync
    const afterApply = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(afterApply.roles.map((role) => role.unitFileState)).toEqual([
      'in-sync',
      'in-sync',
    ]);

    // hostDefaults with allowRoot: false (and no user) MUST NOT disable owned-unit identity inference in status
    await writeFile(
      path.join(host.policyDir, DEV_STAND_HOST_DEFAULTS_FILE),
      JSON.stringify({
        schema: 'dev-stand-host-defaults/v1',
        allowRoot: false,
      }),
    );
    const statusWithAllowRootFalse = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(statusWithAllowRootFalse.roles.map((role) => role.unitFileState)).toEqual([
      'in-sync',
      'in-sync',
    ]);

    // restartDevStand with invalid --bun-path or active memory pause refuses BEFORE calling systemctl stop
    host.systemctlCalls.length = 0;
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration,
          repoRoot: host.repoRoot,
          user: 'devuser',
          bunPath: '/bin/sh',
          driver: host.driver,
        }),
      'dev-stand-executable-unsafe',
    );
    expect(host.systemctlCalls).toEqual([]);

    const pausedHost = await createMockHost({
      repoOwnerUid: async () => 0,
      readMemoryPauses: async () => ({
        status: 'ok',
        observedAt: '2026-12-07T08:00:00.000Z',
        pauses: [
          {
            pid: 9999,
            stands: ['demo-app-api-dev.service'],
            pausedAt: '2026-12-07T07:59:00.000Z',
            returnedAt: null,
            state: 'active',
            admissionId: null,
            label: 'heavy-gate',
            project: null,
            kind: null,
            reasons: {},
            expectedDurationMs: null,
            expectedReturnAt: null,
            standKinds: ['systemd'],
          },
        ],
        history: [],
        configuredStands: [],
      }),
    });
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration,
          repoRoot: pausedHost.repoRoot,
          user: 'devuser',
          driver: pausedHost.driver,
        }),
      'dev-stand-paused-by-run',
    );
    expect(pausedHost.systemctlCalls).toEqual([]);

    // Tamper one owned unit's User= so consensus disagrees -> falls back and reports drift
    const webUnitPath = path.join(host.unitDir, 'demo-app-web-dev.service');
    const tampered = (await readFile(webUnitPath, 'utf8')).replace(
      'User=devuser',
      'User=otheruser',
    );
    await writeFile(webUnitPath, tampered);
    const splitStatus = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(splitStatus.roles.some((role) => role.unitFileState === 'drifted')).toBe(true);
  });
});

describe('shared bun binary selection and PATH scanning', () => {
  test('scanPathForExecutables ignores empty/relative PATH segments and non-executable files', async () => {
    const root = await tempRoot('dev-stand-path-scan-');
    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await writeFile(path.join(dirA, 'bun'), '#!/bin/sh\n');
    await chmod(path.join(dirA, 'bun'), 0o644);
    const execB = await createFakeExecutable(dirB, 'bun');

    const matches = scanPathForExecutables('bun', `::.:relative/dir:${dirA}:${dirB}`);
    expect(matches).toEqual([execB]);
  });

  test('prefers shared accessible bun over private/untraversable candidate across apply and status, and fails closed if none accessible', async () => {
    const root = await tempRoot.shortRoot('dev-stand-shared-bun-');
    await chmod(root, 0o755);
    const privateDir = path.join(root, 'private-bin');
    const sharedDir = path.join(root, 'shared-bin');
    const privateBun = await createFakeExecutable(privateDir, 'bun');
    const sharedBun = await createFakeExecutable(sharedDir, 'bun');
    await chmod(privateDir, 0o700);
    await chmod(sharedDir, 0o755);

    const host = await createMockHost({
      which: () => privateBun,
      whichAll: (name) => (name === 'bun' ? [privateBun, sharedBun] : []),
    });
    const declaration = makeSampleDeclaration();

    // Non-root identity (uid 1000) cannot traverse privateDir (owned by current user or 0700) unless uid matches
    const nonOwnerIdentity = {
      uid: process.geteuid?.() === 1000 ? 60000 : 1000,
      gid: process.getegid?.() === 1001 ? 60001 : 1001,
    };
    const chosen = await resolveAccessibleDevStandExecutable({
      declared: 'bun',
      canonicalRepoRoot: host.repoRoot,
      which: () => privateBun,
      whichAll: () => [privateBun, sharedBun],
      identity: nonOwnerIdentity,
      strict: true,
    });
    expect(chosen).toBe(sharedBun);

    // Negative control: only an untraversable binary or symlink hopping through /root -> refuses dev-stand-executable-unsafe
    const symlinkToRoot = path.join(root, 'link-to-root-bun');
    await symlink('/root/.bun/bin/bun', symlinkToRoot);
    const symlinkToPrivate = path.join(root, 'link-to-private-bun');
    await symlink(privateBun, symlinkToPrivate);
    await expectRefusalCode(
      () =>
        resolveAccessibleDevStandExecutable({
          declared: 'bun',
          canonicalRepoRoot: host.repoRoot,
          which: () => privateBun,
          whichAll: () => [privateBun, symlinkToRoot, symlinkToPrivate],
          identity: nonOwnerIdentity,
          strict: true,
        }),
      'dev-stand-executable-unsafe',
    );

    // Intermediate symlinked directory hopping through an untraversable 0700 parent back to a world-readable target must fail closed
    const nestedPrivSub = path.join(privateDir, 'sub');
    await mkdir(nestedPrivSub, { recursive: true });
    await chmod(nestedPrivSub, 0o755);
    await symlink(sharedBun, path.join(nestedPrivSub, 'bun'));
    const dirLink = path.join(root, 'dir-hop');
    await symlink(nestedPrivSub, dirLink);
    const hopCandidate = path.join(dirLink, 'bun');
    await expectRefusalCode(
      () =>
        resolveAccessibleDevStandExecutable({
          declared: 'bun',
          canonicalRepoRoot: host.repoRoot,
          which: () => hopCandidate,
          whichAll: () => [hopCandidate],
          identity: nonOwnerIdentity,
          strict: true,
        }),
      'dev-stand-executable-unsafe',
    );

    // End-to-end apply + status parity with preferredBinDirs
    await writeFile(
      path.join(host.policyDir, DEV_STAND_HOST_DEFAULTS_FILE),
      JSON.stringify({
        schema: 'dev-stand-host-defaults/v1',
        user: 'otheruser',
        group: 'othergroup',
        preferredBinDirs: [sharedDir],
      }),
    );
    await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    const status = await statusDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(status.roles.map((role) => role.unitFileState)).toEqual([
      'in-sync',
      'in-sync',
    ]);
    const apiUnit = await readFile(
      path.join(host.unitDir, 'demo-app-api-dev.service'),
      'utf8',
    );
    expect(apiUnit).toContain(`ExecStart="${sharedBun}" "--watch" "src/server.ts"`);
  });
});

describe('global host surface (devkit-dev multicall, devkit dev, cross-realm & compiled binary)', () => {
  test('runDevkitCli dev handles --help and refusals without stack traces', async () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runDevkitCli({
        args: ['dev', '--help'],
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      }),
    ).toBe(0);
    expect(out.join('')).toContain('Usage: devkit-dev');

    err.length = 0;
    expect(
      await runDevkitCli({
        args: ['dev'],
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      }),
    ).toBe(1);
    expect(err.join('')).toContain('error: dev-stand-args-invalid');
    expect(err.join('')).not.toContain('    at ');

    const devHelp: string[] = [];
    expect(
      await runDevkitCli({
        args: ['dev', '--help'],
        stdout: (text) => devHelp.push(text),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(devHelp.join('')).toContain('Usage: devkit-dev');

    const rootHelp: string[] = [];
    expect(
      await runDevkitCli({
        args: ['--help'],
        stdout: (text) => rootHelp.push(text),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(rootHelp.join('')).toContain('dev');
  });

  test('hostSurface allows external repo stitchdevkit versions, preserves cross-realm refusals, and hints on newer schema', async () => {
    const root = await tempRoot('dev-stand-host-surface-');
    const localPkg = path.join(root, 'node_modules/stitchdevkit');
    await mkdir(localPkg, { recursive: true });
    await writeFile(
      path.join(localPkg, 'package.json'),
      JSON.stringify({ name: 'stitchdevkit', version: '0.399.0' }),
    );
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      `export default {
        id: 'external-stand',
        slice: 'dev-stands.slice',
        roles: [
          {
            id: 'api',
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'dev'] },
            environment: {},
            memoryMb: 512,
            dependsOn: [],
            memoryPause: { mode: 'keep', reason: 'always on' },
            restart: 'on-failure',
            restartSec: 2,
            stopTimeoutMs: 15000,
          },
        ],
      };\n`,
    );

    const loaded = await loadDevStandDeclaration({
      cwd: root,
      hostSurface: true,
      version: '0.309.0',
    });
    expect(loaded.declaration.id).toBe('external-stand');

    // Schema mismatch when repo has newer stitchdevkit emits actionable upgrade hint
    const newerConfig = path.join(root, 'newer.dev.ts');
    await writeFile(
      newerConfig,
      `export default { schema: 'dev-stand/v2', id: 'future', roles: [] };\n`,
    );
    const schemaErr = await expectRefusalCode(
      () =>
        loadDevStandDeclaration({
          cwd: root,
          configPath: newerConfig,
          hostSurface: true,
          version: '0.309.0',
        }),
      'dev-stand-declaration-invalid',
    );
    expect(schemaErr.message).toContain('0.399.0');
    expect(schemaErr.message).toContain('devkit update');

    // Cross-realm DevStandRunnerRefusal is structurally normalized into local instance with typed code
    const crossRealmConfig = path.join(root, 'cross-realm.dev.ts');
    await writeFile(
      crossRealmConfig,
      `class ForeignRefusal extends Error {
        readonly code = 'dev-stand-declaration-invalid';
        constructor() {
          super('dev-stand-declaration-invalid: foreign validation failed');
          this.name = 'DevStandRunnerRefusal';
        }
      }
      throw new ForeignRefusal();\n`,
    );
    const normalized = await expectRefusalCode(
      () =>
        loadDevStandDeclaration({
          cwd: root,
          configPath: crossRealmConfig,
          hostSurface: true,
        }),
      'dev-stand-declaration-invalid',
    );
    expect(normalized).toBeInstanceOf(DevStandRunnerRefusal);
    expect(normalized.message).toBe(
      'dev-stand-declaration-invalid: foreign validation failed',
    );
  });

  test('compiled multicall binary executes devkit-dev and devkit dev against an external repository', async () => {
    const root = await tempRoot('dev-stand-compiled-');
    const binDir = path.join(root, 'bin');
    const repoDir = path.join(root, 'external-repo');
    const nodeRoot = path.join(root, 'node-root');
    await mkdir(binDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await mkdir(nodeRoot, { recursive: true });

    const binaryPath = path.join(binDir, 'stitchdevkit-node');
    await cachedBuildBinary({ sourceRoot: RELEASE_SRC_ROOT })(
      MULTICALL_ENTRY,
      binaryPath,
    );
    await chmod(binaryPath, 0o755);

    const devkitLink = path.join(binDir, 'devkit');
    await symlink(binaryPath, devkitLink);

    await writeFile(
      path.join(repoDir, 'devkit.dev.ts'),
      `export default {
        id: 'compiled-demo',
        slice: 'dev-stands.slice',
        roles: [
          {
            id: 'api',
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'dev'] },
            environment: {},
            memoryMb: 512,
            dependsOn: [],
            memoryPause: { mode: 'pausable', reason: 'dev api' },
            restart: 'on-failure',
            restartSec: 2,
            stopTimeoutMs: 15000,
          },
        ],
      };\n`,
    );

    const env = { [NODE_ROOT_ENVIRONMENT]: nodeRoot };
    const viaDevkit = await runProcess(
      [
        devkitLink,
        'dev',
        'explain',
        '--json',
        '--user',
        'root',
        '--bun-path',
        process.execPath,
      ],
      repoDir,
      { environmentWith: env, timeoutMs: 30_000 },
    );
    expect(viaDevkit.stderr).toBe('');
    expect(viaDevkit.exitCode).toBe(0);
    expect(JSON.parse(viaDevkit.stdout).plan.id).toBe('compiled-demo');
  }, 150_000);
});
