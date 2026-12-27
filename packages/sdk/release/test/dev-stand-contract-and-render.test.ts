import { describe, expect, test } from 'bun:test';
import { CommandBoundError } from '../../src/command-error.ts';
import {
  type DevStandDeclarationInput,
  DevStandRunnerRefusal,
  defineDevStand,
  resolveDevStandRoleUnit,
} from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { logsDevStand, statusDevStand } from '../src/dev-stand/observe.ts';
import { parseDevStandOwnership } from '../src/dev-stand/ownership-section.ts';
import { applyDevStand, explainDevStand } from '../src/dev-stand/reconcile.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { renderDevStandPlan, renderDevStandSlice } from '../src/dev-stand/render.ts';
import {
  createMockHost,
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';

function singleRoleDeclaration(
  overrides: Partial<DevStandDeclarationInput> = {},
  roleOverrides: Partial<DevStandDeclarationInput['roles'][number]> = {},
): DevStandDeclarationInput {
  return {
    id: 'demo',
    roles: [
      {
        id: 'api',
        command: { executable: 'bun' },
        memoryPause: { mode: 'pausable', reason: 'dev' },
        ...roleOverrides,
      },
    ],
    ...overrides,
  };
}

describe('defineDevStand contract validation', () => {
  test('accepts valid multi-role declaration and applies canonical defaults', () => {
    const declaration = defineDevStand({
      id: 'sample-app',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'API dev process' },
          readiness: { kind: 'http', url: 'http://[::1]:4000/health' },
        },
        {
          id: 'worker',
          unit: 'sample-bg.service',
          cwd: 'apps/worker',
          command: { executable: './scripts/worker.ts', args: ['--dev'] },
          restart: 'no',
          dependsOn: ['api'],
          memoryPause: { mode: 'keep', reason: 'lightweight listener' },
        },
      ],
    });
    expect(declaration.slice).toBe('dev-stands.slice');
    expect(declaration.roles[0]?.cwd).toBe('.');
    expect(declaration.roles[0]?.command.args).toEqual([]);
    expect(declaration.roles[0]?.stopTimeoutMs).toBe(15_000);
    /* Absent in the declaration, so a scheduled role can be told from one that names it; the unit renders `on-failure` after 2 s. */
    expect(declaration.roles[0]?.restart).toBeUndefined();
    expect(declaration.roles[0]?.restartSec).toBeUndefined();
    expect(declaration.roles[0]?.readiness?.timeoutMs).toBe(30_000);
    const [firstRole, secondRole] = declaration.roles;
    expect(firstRole).toBeDefined();
    expect(secondRole).toBeDefined();
    if (!firstRole || !secondRole) return;
    expect(resolveDevStandRoleUnit(declaration.id, firstRole)).toBe(
      'sample-app-api-dev.service',
    );
    expect(resolveDevStandRoleUnit(declaration.id, secondRole)).toBe('sample-bg.service');
  });

  test('rejects unknown fields, forbidden recoverablePaths, reserved ids, and built-in slices', async () => {
    await expectRefusalCode(
      () =>
        defineDevStand({
          id: 'demo',
          // @ts-expect-error negative control for strict schema
          unknownOption: true,
          roles: [
            {
              id: 'api',
              command: { executable: 'bun' },
              memoryPause: { mode: 'pausable', reason: 'dev' },
            },
          ],
        }),
      'dev-stand-declaration-invalid',
    );
    await expectRefusalCode(
      () =>
        defineDevStand({
          id: 'demo',
          recoverablePaths: ['src'],
          roles: [
            {
              id: 'api',
              command: { executable: 'bun' },
              memoryPause: { mode: 'pausable', reason: 'dev' },
            },
          ],
        }),
      'dev-stand-declaration-invalid',
    );

    for (const reservedId of ['stitchdevkit', 'stitchdevkit-apps', 'stitchwire-node']) {
      await expectRefusalCode(
        () => defineDevStand(singleRoleDeclaration({ id: reservedId })),
        'dev-stand-declaration-invalid',
      );
    }

    for (const badSlice of [
      'system.slice',
      'user.slice',
      'machine.slice',
      'bad.service',
    ]) {
      await expectRefusalCode(
        () => defineDevStand(singleRoleDeclaration({ slice: badSlice })),
        'dev-stand-declaration-invalid',
      );
    }
  });

  test('rejects shell launchers, template units, reserved unit prefixes, duplicate units, and cycles', async () => {
    for (const shell of [
      'sh',
      '/bin/sh',
      '/usr/bin/bash',
      'zsh',
      'env',
      '/usr/bin/env',
    ]) {
      await expectRefusalCode(
        () =>
          defineDevStand(
            singleRoleDeclaration(
              {},
              { command: { executable: shell, args: ['-c', 'echo hi'] } },
            ),
          ),
        'dev-stand-declaration-invalid',
      );
    }

    for (const badUnit of [
      'demo@.service',
      'demo@1.service',
      'stitchdevkit-api.service',
      'stitchwire-relay.service',
    ]) {
      await expectRefusalCode(
        () => defineDevStand(singleRoleDeclaration({}, { unit: badUnit })),
        'dev-stand-declaration-invalid',
      );
    }

    await expectRefusalCode(
      () =>
        defineDevStand({
          id: 'demo',
          roles: [
            {
              id: 'a',
              unit: 'shared.service',
              command: { executable: 'bun' },
              memoryPause: { mode: 'pausable', reason: 'a' },
            },
            {
              id: 'b',
              unit: 'shared.service',
              command: { executable: 'bun' },
              memoryPause: { mode: 'pausable', reason: 'b' },
            },
          ],
        }),
      'dev-stand-declaration-invalid',
    );

    await expectRefusalCode(
      () =>
        defineDevStand({
          id: 'demo',
          roles: [
            {
              id: 'a',
              command: { executable: 'bun' },
              dependsOn: ['b'],
              memoryPause: { mode: 'pausable', reason: 'a' },
            },
            {
              id: 'b',
              command: { executable: 'bun' },
              dependsOn: ['a'],
              memoryPause: { mode: 'pausable', reason: 'b' },
            },
          ],
        }),
      'dev-stand-declaration-invalid',
    );
  });

  test('rejects path traversal, globs, newlines, trailing backslashes, bad env keys, and non-loopback readiness URLs', async () => {
    for (const badEnvFile of [
      '../.env',
      '/etc/passwd',
      '.env*',
      '.env?',
      '.env[0]',
      'apps\\.env',
      '.env\\',
      '.env\nExecStart=/bin/id',
      '.',
    ]) {
      await expectRefusalCode(
        () => defineDevStand(singleRoleDeclaration({ envFile: badEnvFile })),
        'dev-stand-declaration-invalid',
      );
    }

    await expectRefusalCode(
      () => defineDevStand(singleRoleDeclaration({}, { cwd: '../escape' })),
      'dev-stand-declaration-invalid',
    );

    await expectRefusalCode(
      () =>
        defineDevStand(
          singleRoleDeclaration(
            {},
            { command: { executable: 'bun', args: ['trailing\\'] } },
          ),
        ),
      'dev-stand-declaration-invalid',
    );

    await expectRefusalCode(
      () =>
        defineDevStand(singleRoleDeclaration({}, { environment: { 'BAD-KEY': '1' } })),
      'dev-stand-declaration-invalid',
    );

    const credentialUrl = new URL('http://127.0.0.1:3000/health');
    credentialUrl.username = 'operator';
    credentialUrl.password = 'token';
    for (const badUrl of [
      'https://127.0.0.1:3000/health',
      'http://example.com:3000/health',
      credentialUrl.toString(),
    ]) {
      await expectRefusalCode(
        () =>
          defineDevStand(
            singleRoleDeclaration({}, { readiness: { kind: 'http', url: badUrl } }),
          ),
        'dev-stand-declaration-invalid',
      );
    }
  });
});

describe('pure systemd rendering and ownership parser', () => {
  test('renders deterministic units with [X-StitchDevKit-DevStand], After=, journal output, PATH, and no PartOf/Requires', () => {
    const declaration = makeSampleDeclaration();
    const input = {
      declaration,
      repoRoot: '/srv/work/demo app %100',
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: {
        api: '/usr/local/bin/bun',
        web: '/usr/local/bin/bun',
      },
    };
    const first = renderDevStandPlan(input);
    const second = renderDevStandPlan(input);
    expect(first).toEqual(second);

    const apiUnit = first.units.find((entry) => entry.roleId === 'api');
    const webUnit = first.units.find((entry) => entry.roleId === 'web');
    expect(apiUnit).toBeDefined();
    expect(webUnit).toBeDefined();
    if (!apiUnit || !webUnit) return;

    expect(apiUnit.contents).toContain('Slice=dev-stands.slice');
    expect(apiUnit.contents).not.toContain('Lifecycle=');
    expect(webUnit.contents).not.toContain('Lifecycle=');
    expect(apiUnit.contents).toContain('TimeoutStopSec=310000ms');
    expect(apiUnit.contents).toContain('MemoryMax=1024M');
    expect(apiUnit.contents).toContain('KillMode=control-group');
    expect(apiUnit.contents).toContain('StandardOutput=journal');
    expect(apiUnit.contents).toContain('StandardError=journal');
    expect(apiUnit.contents).toContain(
      'EnvironmentFile=-/srv/work/demo\\x20app\\x20%%100/.env',
    );
    expect(apiUnit.contents).toContain(
      'Environment="PATH=/usr/local/bin:/srv/work/demo app %%100/apps/api/node_modules/.bin:/srv/work/demo app %%100/node_modules/.bin:/usr/bin:/bin"',
    );
    const rootCwdPlan = renderDevStandPlan({
      declaration: makeSampleDeclaration({
        roles: [
          {
            id: 'root',
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'dev'] },
            memoryPause: { mode: 'pausable', reason: 'Root dev watcher' },
          },
        ],
      }),
      repoRoot: '/srv/work/mono',
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { root: '/usr/local/bin/bun' },
    });
    expect(rootCwdPlan.units[0]?.contents).toContain(
      'Environment="PATH=/usr/local/bin:/srv/work/mono/node_modules/.bin:/usr/bin:/bin"',
    );
    expect(apiUnit.contents).not.toContain('PartOf=');
    expect(apiUnit.contents).not.toContain('Requires=');

    expect(webUnit.contents).toContain(
      'After=network.target\nAfter=demo-app-api-dev.service',
    );
    expect(webUnit.contents).toContain(
      'EnvironmentFile=-/srv/work/demo\\x20app\\x20%%100/.env',
    );
    expect(webUnit.contents).toContain(
      'EnvironmentFile=-/srv/work/demo\\x20app\\x20%%100/apps/web/.env.local',
    );

    const parsed = parseDevStandOwnership(apiUnit.contents);
    expect(parsed).toEqual({
      id: 'demo-app',
      role: 'api',
      root: '/srv/work/demo app %100',
      digest: apiUnit.bodyDigest,
    });
    expect(parseDevStandOwnership('[Unit]\nDescription=foreign\n')).toBeNull();

    const slice = renderDevStandSlice('dev-stands.slice');
    expect(slice.contents).toContain('MemoryAccounting=yes');
    expect(slice.contents).toContain('CPUAccounting=yes');
  });

  test('omits RestartSec when restart is "no"', () => {
    const declaration = defineDevStand({
      id: 'oneshot-dev',
      roles: [
        {
          id: 'runner',
          command: { executable: 'bun', args: ['run', 'dev'] },
          restart: 'no',
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    const plan = renderDevStandPlan({
      declaration,
      repoRoot: '/srv/work/app',
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { runner: '/usr/local/bin/bun' },
    });
    expect(plan.units[0]?.contents).toContain('Restart=no');
    expect(plan.units[0]?.contents).not.toContain('RestartSec=');
  });
});

describe('cross-platform explain and Linux identity/root guards', () => {
  test('explain works on unsupported platforms with zero getent/systemctl calls, while host commands fail with dev-stand-linux-required', async () => {
    const host = await createMockHost({
      platform: 'win32',
      previewIdentity: () => ({ user: 'devuser', group: 'staff' }),
      lookupPasswd: async () => {
        throw new Error('lookupPasswd must not run on win32');
      },
      lookupGroup: async () => {
        throw new Error('lookupGroup must not run on win32');
      },
      runSystemctl: async () => {
        throw new Error('systemctl must not run on win32');
      },
      showUnits: async () => {
        throw new Error('showUnits must not run on win32');
      },
    });
    const declaration = makeSampleDeclaration();

    const explained = await explainDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(explained.plan.user).toBe('devuser');
    expect(explained.plan.group).toBe('staff');
    expect(explained.startWaves).toEqual([['api'], ['web']]);
    expect(explained.stopWaves).toEqual([['web'], ['api']]);

    await expectRefusalCode(
      () => applyDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-linux-required',
    );
    await expectRefusalCode(
      () => upDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-linux-required',
    );
    await expectRefusalCode(
      () => downDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-linux-required',
    );
    await expectRefusalCode(
      () => statusDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-linux-required',
    );
    await expectRefusalCode(
      () => logsDevStand({ declaration, driver: host.driver }),
      'dev-stand-linux-required',
    );
    await expectRefusalCode(
      () => removeDevStand({ declaration, repoRoot: host.repoRoot, driver: host.driver }),
      'dev-stand-linux-required',
    );
  });

  test('resolves omitted --group from passwd.gid on Linux and refuses root-owned repo without --allow-root or --user', async () => {
    const host = await createMockHost();
    const declaration = makeSampleDeclaration();

    const explained = await explainDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(explained.plan.user).toBe('devuser');
    expect(explained.plan.group).toBe('devgroup');

    if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
      await expectRefusalCode(
        () =>
          explainDevStand({
            declaration,
            repoRoot: host.repoRoot,
            driver: host.driver,
          }),
        'dev-stand-root-user-refused',
      );
      const allowed = await explainDevStand({
        declaration,
        repoRoot: host.repoRoot,
        driver: host.driver,
        allowRoot: true,
      });
      expect(allowed.plan.user).toBe('root');
      expect(allowed.plan.group).toBe('root');
    }

    const nonRootDriver = createDefaultDevStandHostDriver({
      platform: 'linux',
      systemdUnitDir: '/etc/systemd/system',
      effectiveUid: () => 1000,
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: host.repoRoot,
          driver: nonRootDriver,
          user: 'devuser',
        }),
      'dev-stand-root-required',
    );
  });
});

describe('dev logs past the output budget', () => {
  test('refuses by name, naming the units and what to ask instead', async () => {
    const host = await createMockHost({
      runJournalctlCapture: async () => {
        throw new CommandBoundError('output-budget');
      },
    });
    const declaration = makeSampleDeclaration();
    const refused = await logsDevStand({
      declaration,
      driver: host.driver,
      since: '1h',
      lines: 10_000,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DevStandRunnerRefusal);
    const message = refused instanceof Error ? refused.message : '';
    expect(message).toStartWith('dev-stand-logs-output-budget-exceeded: ');
    expect(message).toContain('-api-dev.service');
    expect(message).toContain('--match');
  });
});
