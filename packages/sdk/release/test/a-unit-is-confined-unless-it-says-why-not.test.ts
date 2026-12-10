import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { SystemdIsolationSchema } from '../src/contract/systemd-isolation.ts';
import { SystemdManagedPolicySchema } from '../src/contract/systemd-policy.ts';
import { parseSystemdSecurity } from '../src/foreign-text/systemd-analyze-security.ts';
import { unitIsolationOf } from '../src/host-apps/unit-isolation.ts';
import {
  renderIsolationProfile,
  renderServiceConfinement,
} from '../src/supervisor/systemd-service-confinement.ts';
import {
  hiddenRootsOf,
  isHostSystemdUnitDirectory,
  refuseHostUnitHidingItsPaths,
  refuseUnitPathsHiddenFromIt,
  UnitPathHiddenByIsolationRefusal,
} from '../src/supervisor/unit-hidden-paths.ts';

/*
 * A unit a release writes is confined by default: the sandbox settings systemd offers that an
 * application of the node does not need. Giving one up is a word in the declaration with its
 * reason. The doctor reads systemd's own score of each unit and the settings that lower it.
 */

const roots = temporaryRoots();
const analyzeTest = testRequiring(
  missingFrom(needs.linux(), needs.command('systemd-analyze')),
);

const POLICY = SystemdManagedPolicySchema.parse({
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 64,
  oomPolicy: 'stop',
  killMode: 'mixed',
  restart: { condition: 'on-failure', delayMs: 1_000 },
});

function confinement(policy: typeof POLICY | undefined): string[] {
  return renderServiceConfinement({
    policy,
    afterKill: [],
    memoryMb: 256,
    cpuPercent: 50,
    stateRoot: '/srv/example/state',
    directories: [],
    log: 'journal',
  });
}

const SECURITY_TEXT = `  NAME                         DESCRIPTION                                              EXPOSURE
✗ RemoteIPAddressDeny=         Service defines no IP address allow list                      0.2
✓ SystemCallFilter=~@swap      System call allow list defined for service
✗ PrivateNetwork=              Service has access to the host's network                      0.5
✗ RootDirectory=/RootImage=    Service runs within the host's root directory                 0.1
- SupplementaryGroups=         Service runs as root, option does not matter
✗ UMask=                       Files created by service are world-readable by default        0.1

→ Overall exposure level for devkit-probe-a.service: 2.0 OK :-)
`;

describe('a unit is confined unless its declaration says why not', () => {
  test('every revision-bound unit carries the whole profile, with a policy or without one', () => {
    for (const lines of [confinement(POLICY), confinement(undefined)]) {
      for (const expected of [
        'NoNewPrivileges=true',
        'ProtectSystem=strict',
        'ProtectHome=read-only',
        'PrivateDevices=true',
        'ProtectKernelTunables=true',
        'RestrictNamespaces=true',
        'SystemCallFilter=@system-service',
        'SystemCallErrorNumber=EPERM',
        'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
        'CapabilityBoundingSet=',
        'ProtectProc=invisible',
      ])
        expect(lines).toContain(expected);
      /* JavaScript engines write executable memory; the setting would kill them at once. */
      expect(lines.some((line) => line.startsWith('MemoryDenyWriteExecute'))).toBe(false);
    }
  });

  test('a relaxed setting leaves its lines out and only its lines, and what always holds still holds', () => {
    const policy = SystemdManagedPolicySchema.parse({
      ...POLICY,
      isolation: {
        relax: [
          {
            setting: 'system-calls',
            reason: 'the role loads a native module that calls io_uring',
          },
          { setting: 'home', reason: 'the role reads a cache under its account home' },
        ],
      },
    });
    const lines = confinement(policy);
    expect(lines.some((line) => line.startsWith('SystemCallFilter='))).toBe(false);
    expect(lines.some((line) => line.startsWith('ProtectHome='))).toBe(false);
    expect(lines).toContain('PrivateDevices=true');
    expect(lines).toContain('NoNewPrivileges=true');
    expect(
      renderIsolationProfile(undefined).length -
        renderIsolationProfile(policy.isolation).length,
    ).toBe(4);
  });

  test('a relaxed setting without a reason, twice, or one the profile does not have is refused by name', () => {
    const issues = (relax: unknown) =>
      SystemdIsolationSchema.safeParse({ relax }).error?.issues.map(
        (issue) => issue.message,
      ) ?? [];
    expect(issues([{ setting: 'devices', reason: ' ' }])).toEqual([
      'a relaxed isolation setting says why',
    ]);
    expect(
      issues([
        { setting: 'devices', reason: 'a serial port' },
        { setting: 'devices', reason: 'another one' },
      ]),
    ).toEqual(['each isolation setting is relaxed once']);
    expect(issues([{ setting: 'no-new-privileges', reason: 'wanted' }])).toHaveLength(1);
    expect(issues([{ setting: 'kernel', reason: 'two\nlines' }])).toEqual([
      'the reason is one line',
    ]);
  });

  test("systemd's table reads as the score and what lowers it, the largest first", () => {
    expect(parseSystemdSecurity(SECURITY_TEXT)).toEqual({
      exposure: 2,
      rating: 'OK',
      weakenedBy: [
        { setting: 'PrivateNetwork=', exposure: 0.5 },
        { setting: 'RemoteIPAddressDeny=', exposure: 0.2 },
        { setting: 'RootDirectory=/RootImage=', exposure: 0.1 },
        { setting: 'UMask=', exposure: 0.1 },
      ],
    });
    expect(parseSystemdSecurity('Unit devkit-probe-a.service not found.\n')).toBeNull();
  });

  test('the doctor scores each unit once, names one it cannot read, and says when there is no tool', async () => {
    const asked: string[] = [];
    const report = await unitIsolationOf(
      ['a.service', 'b.service', 'a.service'],
      async (unit) => {
        asked.push(unit);
        return unit === 'a.service'
          ? { exitCode: 0, stdout: SECURITY_TEXT, stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'Unit b.service not found.' };
      },
    );
    expect(asked).toEqual(['a.service', 'b.service']);
    expect(report).toEqual({
      status: 'measured',
      units: [
        {
          unit: 'a.service',
          exposure: 2,
          rating: 'OK',
          weakenedBy: [
            { setting: 'PrivateNetwork=', exposure: 0.5 },
            { setting: 'RemoteIPAddressDeny=', exposure: 0.2 },
            { setting: 'RootDirectory=/RootImage=', exposure: 0.1 },
            { setting: 'UMask=', exposure: 0.1 },
          ],
        },
      ],
      unreadable: [{ unit: 'b.service', reason: 'Unit b.service not found.' }],
    });
    expect(await unitIsolationOf(['a.service'], async () => null)).toEqual({
      status: 'unavailable',
      reason: 'systemd-analyze is not installed on this host',
    });
  });

  test('a unit naming a path its own PrivateTmp hides is refused by the directive, the path and the field, and only then', () => {
    const unit = (lines: readonly string[]) =>
      [
        '[Service]',
        'WorkingDirectory=/srv/shop/releases/a',
        'ExecStart="/usr/local/bin/bun" "/srv/shop/releases/a/server.js"',
        'EnvironmentFile=-/etc/shop/environment',
        'Environment="STATE=/srv/shop/state"',
        ...lines,
        ...confinement(undefined),
        '',
      ].join('\n');
    const refusalOf = (contents: string) => {
      try {
        refuseUnitPathsHiddenFromIt('shop-web.service', contents);
        return null;
      } catch (error) {
        return error instanceof UnitPathHiddenByIsolationRefusal
          ? {
              field: error.field,
              target: error.target,
              directive: error.directive,
              message: error.message,
            }
          : { thrown: String(error) };
      }
    };
    expect(refusalOf(unit([]))).toBeNull();
    const cases: [line: string, field: string, target: string][] = [
      ['ExecStartPre=+/tmp/shop/prepare.sh', 'ExecStartPre', '/tmp/shop/prepare.sh'],
      ['ReadWritePaths=-/var/tmp/shop-cache', 'ReadWritePaths', '/var/tmp/shop-cache'],
      ['Environment="CACHE=/tmp/shop cache"', 'Environment', '/tmp/shop cache'],
      ['EnvironmentFile=-/tmp/shop.env', 'EnvironmentFile', '/tmp/shop.env'],
      ['StandardOutput=append:/tmp/shop.log', 'StandardOutput', '/tmp/shop.log'],
    ];
    for (const [line, field, target] of cases) {
      const refused = refusalOf(unit([line]));
      expect(refused).toMatchObject({ field, target, directive: 'PrivateTmp=true' });
      expect(refused?.message ?? '').toStartWith(
        `unit-path-hidden-by-isolation: shop-web.service ${field} ${target} is under `,
      );
    }
    const atTmp = unit(['WorkingDirectory=/tmp/shop/releases/a']);
    expect(refusalOf(atTmp.replace('PrivateTmp=true', 'PrivateTmp=false'))).toBeNull();
    expect(hiddenRootsOf('[Service]\nPrivateTmp=disconnected\n')).toEqual([
      { root: '/tmp', directive: 'PrivateTmp=disconnected' },
      { root: '/var/tmp', directive: 'PrivateTmp=disconnected' },
    ]);
  });

  test("only a unit bound for the host's unit directory is judged: a file written anywhere else is not a unit systemd starts", () => {
    const contents = [
      '[Service]',
      'WorkingDirectory=/tmp/shop',
      'PrivateTmp=true',
      '',
    ].join('\n');
    expect(() =>
      refuseHostUnitHidingItsPaths('/srv/build/units/shop.service', contents),
    ).not.toThrow();
    expect(() =>
      refuseHostUnitHidingItsPaths(
        '/etc/systemd/system/shop.service',
        new TextEncoder().encode(contents),
      ),
    ).toThrow(
      'unit-path-hidden-by-isolation: shop.service WorkingDirectory /tmp/shop is under /tmp',
    );
    expect(isHostSystemdUnitDirectory('/run/systemd/system/')).toBe(true);
    expect(isHostSystemdUnitDirectory('/etc/systemd/user')).toBe(false);
  });

  analyzeTest(
    "systemd scores the profile's unit far below the unit it replaces, and its own text reads",
    async () => {
      const root = await roots('unit-isolation-');
      const unitText = (lines: readonly string[]) =>
        ['[Service]', 'ExecStart=/usr/bin/true', 'User=nobody', ...lines, ''].join('\n');
      const before = ['NoNewPrivileges=true', 'PrivateTmp=true', 'ProtectSystem=strict'];
      await writeFile(path.join(root, 'devkit-probe-before.service'), unitText(before));
      await writeFile(
        path.join(root, 'devkit-probe-after.service'),
        unitText(renderIsolationProfile(undefined)),
      );
      const score = async (unit: string) => {
        const outcome = await runProcess(
          ['systemd-analyze', 'security', '--offline=true', '--no-pager', unit],
          root,
          { environmentWith: { SYSTEMD_COLORS: '0' } },
        );
        const reading = parseSystemdSecurity(outcome.stdout);
        if (reading === null) throw new Error(`no score for ${unit}: ${outcome.stderr}`);
        return reading;
      };
      const unconfined = await score('devkit-probe-before.service');
      const after = await score('devkit-probe-after.service');
      expect(unconfined.exposure).toBeGreaterThan(8);
      expect(after.exposure).toBeLessThanOrEqual(3);
      expect(after.weakenedBy.map((entry) => entry.setting)).not.toContain(
        'PrivateDevices=',
      );
      expect(unconfined.weakenedBy.map((entry) => entry.setting)).toContain(
        'PrivateDevices=',
      );
    },
  );
});
