import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLaunchdStartingState, parseLaunchctlPrint } from 'stitchkit/service-host';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import {
  assertRootForSystemUnitDir,
  assertSupportedHost,
  createDefaultDevStandHostDriver,
  resolveDevStandIdentity,
} from '../src/dev-stand/host-driver.ts';
import {
  parseLsofListeningPorts,
  readProcessTreeListeningPortsDarwin,
} from '../src/dev-stand/listening-ports.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from '../src/supervisor/launchd-labels.ts';
import {
  LaunchdAgentRefusal,
  loadAndStartLaunchdAgent,
  resolveLaunchdUserDomain,
  restartLaunchdAgent,
  stopLaunchdAgent,
} from '../src/supervisor/launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  launchdSnapshotToUnitSnapshot,
  readLaunchdLogTail,
  readLaunchdProcessMetrics,
  waitForLaunchdStartSettlement,
} from '../src/supervisor/launchd-managed-inspect.ts';
import {
  defaultDarwinLaunchdPaths,
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  LaunchdPlistRefusal,
  parseManagedLaunchdPlistOwnership,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';
import {
  LaunchdScheduleRefusal,
  translateSystemdScheduleToLaunchd,
} from '../src/supervisor/launchd-schedule.ts';
import type { ProcessRow } from '../src/system/process-table.ts';

const tempRoot = temporaryRoots();
const OwnershipSchema = z.strictObject({
  name: z.string().min(1),
  args: z.array(z.string()),
  digest: z.string().min(1),
});

function fakeOutcome(exitCode: number | null, stdout = '', stderr = ''): CommandOutcome {
  return {
    exitCode,
    signal: null,
    descendantsStopped: false,
    stdout: Buffer.from(stdout, 'utf8'),
    stderr: Buffer.from(stderr, 'utf8'),
  };
}

function fakePrint(fields: {
  service: string;
  state?: string;
  jobState?: string;
  pid?: number;
  runs?: number;
  lastExitCode?: string;
  lastTerminatingSignal?: string;
  path?: string;
}): string {
  const lines = [`${fields.service} = {`];
  if (fields.state !== undefined) lines.push(`\tstate = ${fields.state}`);
  if (fields.jobState !== undefined) lines.push(`\tjob state = ${fields.jobState}`);
  if (fields.runs !== undefined) lines.push(`\truns = ${fields.runs}`);
  if (fields.pid !== undefined) lines.push(`\tpid = ${fields.pid}`);
  if (fields.lastExitCode !== undefined)
    lines.push(`\tlast exit code = ${fields.lastExitCode}`);
  if (fields.lastTerminatingSignal !== undefined)
    lines.push(`\tlast terminating signal = ${fields.lastTerminatingSignal}`);
  if (fields.path !== undefined) lines.push(`\tpath = ${fields.path}`);
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

describe('launchd labels, paths, and XML-safe ownership codec', () => {
  test('derives canonical labels, filenames, and darwin paths', async () => {
    expect(QUICK_RUN_LAUNCHD_LABEL_PREFIX).toBe('com.stitchdevkit.process.');
    expect(DEV_STAND_LAUNCHD_LABEL_PREFIX).toBe('com.stitchdevkit.dev.');
    expect(quickRunLaunchdLabel('api')).toBe('com.stitchdevkit.process.api');
    expect(quickRunLaunchdPlistFilename('api')).toBe(
      'com.stitchdevkit.process.api.plist',
    );
    expect(devStandLaunchdLabel('demo-web.service')).toBe(
      'com.stitchdevkit.dev.demo-web',
    );
    expect(devStandLaunchdLabel('demo-web')).toBe('com.stitchdevkit.dev.demo-web');
    expect(devStandLaunchdPlistFilename('demo-web.service')).toBe(
      'com.stitchdevkit.dev.demo-web.plist',
    );

    const root = await tempRoot('launchd-paths');
    const paths = defaultDarwinLaunchdPaths({
      homeDir: '/Users/fixture-user',
      targetRoot: root,
    });
    expect(paths.agentsDir).toBe(
      path.join(root, 'Users/fixture-user/Library/LaunchAgents'),
    );
    expect(paths.logRoot).toBe(
      path.join(
        root,
        'Users/fixture-user/Library/Application Support/StitchDevKit/apps/logs',
      ),
    );
    expect(paths.policyDir).toBe(
      path.join(root, 'Users/fixture-user/.config/stitchdevkit'),
    );
    expect(paths.stateRoot).toBe(
      path.join(
        root,
        'Users/fixture-user/Library/Application Support/StitchDevKit/apps/state',
      ),
    );
  });

  test('stamps XML-safe Base64 markers with -- args and refuses tampering/duplicates/bad XML', async () => {
    const baseXml = await renderManagedLaunchdPlist({
      launcher: null,
      label: quickRunLaunchdLabel('worker'),
      programArguments: ['/opt/homebrew/bin/bun', 'run', '--watch', '--frozen-lockfile'],
      workingDirectory: '/tmp/workspace',
      homeDir: '/Users/fixture-user',
      runAtLoad: true,
      keepAlive: true,
      standardOutPath: '/tmp/worker.log',
      standardErrorPath: '/tmp/worker.log',
    });

    const stamped = stampManagedLaunchdPlist(baseXml, 'quick-run', {
      name: 'worker',
      args: ['run', '--watch', '--frozen-lockfile'],
    });
    const comment = /<!-- ([^\n]+) -->/u.exec(stamped.contents);
    expect(comment?.[1]).toBeDefined();
    expect(comment?.[1]?.includes('--')).toBe(false);
    expect(() => parsePlistDict(stamped.contents)).not.toThrow();

    const parsed = parseManagedLaunchdPlistOwnership(
      stamped.contents,
      'quick-run',
      OwnershipSchema,
    );
    expect(parsed).toEqual({
      name: 'worker',
      args: ['run', '--watch', '--frozen-lockfile'],
      digest: stamped.bodyDigest,
    });

    const parseQr = (xml: string) =>
      parseManagedLaunchdPlistOwnership(xml, 'quick-run', OwnershipSchema);
    expect(
      parseManagedLaunchdPlistOwnership(stamped.contents, 'dev-stand', OwnershipSchema),
    ).toBeNull();
    expect(parseQr(stamped.contents.replace('--watch', '--hot'))).toBeNull();
    expect(
      parseQr(stamped.contents.replace('</plist>', `${comment?.[0]}\n</plist>`)),
    ).toBeNull();
    expect(parseQr(stamped.contents.replace('</dict>', ''))).toBeNull();
    expect(
      parseQr(stamped.contents.replace(/v1:[A-Za-z0-9+/=]+/u, 'v1:%%%invalid%%%')),
    ).toBeNull();
    expect(() => stampManagedLaunchdPlist(stamped.contents, 'quick-run', {})).toThrow(
      LaunchdPlistRefusal,
    );
  });
});

describe('renderManagedLaunchdPlist and schedule translation', () => {
  test('merges .env files (including 0-byte), explicit env, PORT, KeepAlive, ExitTimeOut, and schedule', async () => {
    const dir = await tempRoot('launchd-render');
    const [emptyEnv, baseEnv, overrideEnv] = [
      'empty.env',
      'base.env',
      'override.env',
    ].map((f) => path.join(dir, f));
    if (!emptyEnv || !baseEnv || !overrideEnv) throw new Error('missing fixture path');
    await writeFile(emptyEnv, '');
    await writeFile(baseEnv, 'FROM_FILE=base\nOVERRIDE_ME=file\nPORT=3000\n');
    await writeFile(overrideEnv, 'FROM_FILE=override\n');

    const homeWithCargo = path.join(dir, 'home-with-cargo');
    await mkdir(path.join(homeWithCargo, '.cargo', 'bin'), { recursive: true });
    const xml = await renderManagedLaunchdPlist({
      launcher: null,
      label: devStandLaunchdLabel('api.service'),
      programArguments: ['/opt/homebrew/bin/bun', 'src/server.ts'],
      workingDirectory: path.join(dir, 'apps/api'),
      repoRoot: dir,
      homeDir: homeWithCargo,
      envFiles: [emptyEnv, baseEnv, overrideEnv],
      env: { OVERRIDE_ME: 'explicit' },
      port: 4100,
      runAtLoad: true,
      keepAlive: { successfulExit: false },
      throttleInterval: 3,
      exitTimeoutSec: 15,
      schedule: { everyMs: 60_000 },
      standardOutPath: path.join(dir, 'api.log'),
      standardErrorPath: path.join(dir, 'api.log'),
    });

    const dict = parsePlistDict(xml);
    expect(dict.get('Label')).toEqual({
      kind: 'string',
      value: 'com.stitchdevkit.dev.api',
    });
    expect(xml).toContain('<key>ExitTimeOut</key>\n    <integer>15</integer>');
    expect(xml).toContain('<key>StartInterval</key>\n    <integer>60</integer>');
    expect(xml).toContain('<key>SuccessfulExit</key>');

    const envDict = dict.get('EnvironmentVariables');
    expect(envDict?.kind).toBe('dict');
    if (envDict?.kind === 'dict') {
      expect(envDict.entries.get('FROM_FILE')).toEqual({
        kind: 'string',
        value: 'override',
      });
      expect(envDict.entries.get('OVERRIDE_ME')).toEqual({
        kind: 'string',
        value: 'explicit',
      });
      expect(envDict.entries.get('PORT')).toEqual({ kind: 'string', value: '4100' });
      expect(envDict.entries.get('HOME')).toEqual({
        kind: 'string',
        value: homeWithCargo,
      });
      const pathVal = envDict.entries.get('PATH');
      expect(pathVal?.kind === 'string' && pathVal.value).toContain('/opt/homebrew/bin');
      expect(pathVal?.kind === 'string' && pathVal.value).toContain(
        path.posix.join(homeWithCargo, '.bun/bin'),
      );
      expect(pathVal?.kind === 'string' && pathVal.value).toContain(
        path.posix.join(homeWithCargo, '.cargo/bin'),
      );
      expect(pathVal?.kind === 'string' && pathVal.value).toContain(
        path.join(dir, 'node_modules/.bin'),
      );
    }

    // Negative control: when ~/.cargo/bin does not exist (or is a file, not a directory), PATH omits it.
    const homeWithoutCargo = path.join(dir, 'home-without-cargo');
    await mkdir(homeWithoutCargo, { recursive: true });
    const xmlNoCargo = await renderManagedLaunchdPlist({
      launcher: null,
      label: quickRunLaunchdLabel('no-cargo'),
      programArguments: ['/opt/homebrew/bin/bun', 'src/server.ts'],
      workingDirectory: path.join(dir, 'apps/api'),
      homeDir: homeWithoutCargo,
      runAtLoad: true,
      keepAlive: true,
      standardOutPath: path.join(dir, 'no-cargo.log'),
      standardErrorPath: path.join(dir, 'no-cargo.log'),
    });
    const envNoCargo = parsePlistDict(xmlNoCargo).get('EnvironmentVariables');
    expect(envNoCargo?.kind).toBe('dict');
    if (envNoCargo?.kind === 'dict') {
      const noCargoPath = envNoCargo.entries.get('PATH');
      expect(noCargoPath?.kind).toBe('string');
      if (noCargoPath?.kind === 'string') {
        expect(noCargoPath.value).not.toContain('.cargo/bin');
        expect(noCargoPath.value).toContain(
          path.posix.join(homeWithoutCargo, '.bun/bin'),
        );
      }
    }

    const homeFileCargo = path.join(dir, 'home-file-cargo');
    await mkdir(path.join(homeFileCargo, '.cargo'), { recursive: true });
    await writeFile(path.join(homeFileCargo, '.cargo', 'bin'), 'not-a-dir', 'utf8');
    const xmlFileCargo = await renderManagedLaunchdPlist({
      launcher: null,
      label: quickRunLaunchdLabel('file-cargo'),
      programArguments: ['/opt/homebrew/bin/bun', 'src/server.ts'],
      workingDirectory: path.join(dir, 'apps/api'),
      homeDir: homeFileCargo,
      runAtLoad: true,
      keepAlive: true,
      standardOutPath: path.join(dir, 'file-cargo.log'),
      standardErrorPath: path.join(dir, 'file-cargo.log'),
    });
    const envFileCargo = parsePlistDict(xmlFileCargo).get('EnvironmentVariables');
    expect(envFileCargo?.kind).toBe('dict');
    if (envFileCargo?.kind === 'dict') {
      const fileCargoPath = envFileCargo.entries.get('PATH');
      expect(fileCargoPath?.kind === 'string' && fileCargoPath.value).not.toContain(
        '.cargo/bin',
      );
    }
  });

  test('fails closed on missing/symlinked/malformed .env files and invalid exitTimeoutSec', async () => {
    const dir = await tempRoot('launchd-env-fail');
    const badEnv = path.join(dir, 'bad.env');
    const targetEnv = path.join(dir, 'real.env');
    const linkEnv = path.join(dir, 'link.env');
    await writeFile(badEnv, 'UNCLOSED="missing-quote\n');
    await writeFile(targetEnv, 'OK=1\n');
    await symlink(targetEnv, linkEnv);

    const programArguments: readonly [string, ...string[]] = ['/usr/bin/true'];
    const base = {
      label: quickRunLaunchdLabel('bad'),
      programArguments,
      workingDirectory: dir,
      homeDir: '/Users/fixture-user',
      runAtLoad: false,
      keepAlive: false,
      standardOutPath: path.join(dir, 'bad.log'),
      standardErrorPath: path.join(dir, 'bad.log'),
    };
    await expect(
      renderManagedLaunchdPlist({
        launcher: null,
        ...base,
        envFiles: [path.join(dir, 'absent.env')],
      }),
    ).rejects.toThrow(LaunchdPlistRefusal);
    await expect(
      renderManagedLaunchdPlist({ launcher: null, ...base, envFiles: [linkEnv] }),
    ).rejects.toThrow(LaunchdPlistRefusal);
    await expect(
      renderManagedLaunchdPlist({ launcher: null, ...base, envFiles: [badEnv] }),
    ).rejects.toThrow(LaunchdPlistRefusal);
    await expect(
      renderManagedLaunchdPlist({ launcher: null, ...base, exitTimeoutSec: 0 }),
    ).rejects.toThrow(LaunchdPlistRefusal);
  });

  test('translates supported interval/calendar schedules and refuses unrepresentable ones', () => {
    expect(translateSystemdScheduleToLaunchd({ everyMs: 30_000 })).toEqual({
      startInterval: 30,
    });
    expect(
      translateSystemdScheduleToLaunchd({ calendar: 'minutely', catchUp: true }),
    ).toEqual({ startCalendarInterval: {} });
    expect(
      translateSystemdScheduleToLaunchd({ calendar: 'hourly', catchUp: true }),
    ).toEqual({ startCalendarInterval: { minute: 0 } });
    expect(
      translateSystemdScheduleToLaunchd({ calendar: 'daily', catchUp: true }),
    ).toEqual({ startCalendarInterval: { hour: 0, minute: 0 } });
    expect(
      translateSystemdScheduleToLaunchd({ calendar: 'weekly', catchUp: true }),
    ).toEqual({ startCalendarInterval: { weekday: 1, hour: 0, minute: 0 } });
    expect(
      translateSystemdScheduleToLaunchd({
        calendar: '*-*-* */6:00:00',
        catchUp: true,
      }),
    ).toEqual({
      startCalendarInterval: [
        { hour: 0, minute: 0 },
        { hour: 6, minute: 0 },
        { hour: 12, minute: 0 },
        { hour: 18, minute: 0 },
      ],
    });
    expect(
      translateSystemdScheduleToLaunchd({
        calendar: 'Mon,Fri *-*-* 09:30:00',
        catchUp: true,
      }),
    ).toEqual({
      startCalendarInterval: [
        { weekday: 1, hour: 9, minute: 30 },
        { weekday: 5, hour: 9, minute: 30 },
      ],
    });

    for (const bad of [
      { everyMs: 1_500 },
      { calendar: '2026-01-01 00:00:00', catchUp: true },
      { calendar: '*-*-* 03:00:30', catchUp: true },
      { calendar: '*-*-* 03:00:00 UTC', catchUp: true },
    ]) {
      expect(() => translateSystemdScheduleToLaunchd(bad)).toThrow(
        LaunchdScheduleRefusal,
      );
    }
  });
});

describe('launchctl lifecycle, inspection, logs, ports, and host driver', () => {
  test('resolves system / gui / user domains', async () => {
    expect(await resolveLaunchdUserDomain(0)).toBe('system');
    expect(await resolveLaunchdUserDomain(501, async () => fakeOutcome(0))).toBe(
      'gui/501',
    );
    expect(await resolveLaunchdUserDomain(501, async () => fakeOutcome(113))).toBe(
      'user/501',
    );
  });

  test('reloads owned agent with /private equivalence, retries transition race, refuses foreign plist', async () => {
    const calls: string[][] = [];
    let prints = 0;
    let bootstraps = 0;
    const domain = 'gui/501';
    const label = 'com.stitchdevkit.process.api';
    const plistPath = '/var/folders/demo/com.stitchdevkit.process.api.plist';
    const service = `${domain}/${label}`;

    const res = await loadAndStartLaunchdAgent({
      domain,
      label,
      plistPath,
      startNow: true,
      sleep: async () => {},
      runLaunchctl: async (args) => {
        calls.push([...args]);
        if (args[0] === 'print') {
          prints += 1;
          if (prints === 1) {
            return fakeOutcome(
              0,
              fakePrint({
                service,
                state: 'running',
                pid: 200,
                path: `/private${plistPath}`,
              }),
            );
          }
          if (prints === 2) return fakeOutcome(113);
          return fakeOutcome(
            0,
            fakePrint({ service, state: 'not running', path: plistPath }),
          );
        }
        if (args[0] === 'bootstrap') {
          bootstraps += 1;
          return bootstraps === 1
            ? fakeOutcome(5, '', 'Bootstrap failed: 5: Input/output error')
            : fakeOutcome(0);
        }
        return fakeOutcome(0);
      },
    });
    expect(res).toMatchObject({ bootstrapAttempts: 2, kickstarted: true });
    expect(calls.map((c) => c[0])).toEqual([
      'print',
      'bootout',
      'print',
      'enable',
      'bootstrap',
      'bootstrap',
      'print',
      'kickstart',
    ]);

    const foreignCalls: string[][] = [];
    await expect(
      loadAndStartLaunchdAgent({
        domain,
        label,
        plistPath,
        runLaunchctl: async (args) => {
          foreignCalls.push([...args]);
          return fakeOutcome(
            0,
            fakePrint({
              service,
              state: 'running',
              path: '/Library/LaunchAgents/foreign.plist',
            }),
          );
        },
      }),
    ).rejects.toThrow(LaunchdAgentRefusal);
    expect(foreignCalls).toEqual([['print', service]]);
  });

  test('restarts via kickstart -k or bootstrap and stops via bootout with foreign guard', async () => {
    const domain = 'gui/501';
    const label = 'com.stitchdevkit.dev.web';
    const plistPath =
      '/Users/fixture-user/Library/LaunchAgents/com.stitchdevkit.dev.web.plist';
    const service = `${domain}/${label}`;

    expect(
      (
        await restartLaunchdAgent({
          domain,
          label,
          plistPath,
          runLaunchctl: async (args) =>
            args[0] === 'print'
              ? fakeOutcome(0, fakePrint({ service, state: 'running', path: plistPath }))
              : fakeOutcome(0),
        })
      ).mode,
    ).toBe('kickstarted');

    let bootstrapped = false;
    expect(
      (
        await restartLaunchdAgent({
          domain,
          label,
          plistPath,
          runLaunchctl: async (args) => {
            if (args[0] === 'bootstrap') {
              bootstrapped = true;
              return fakeOutcome(0);
            }
            if (args[0] === 'print') {
              return bootstrapped
                ? fakeOutcome(
                    0,
                    fakePrint({ service, state: 'waiting', path: plistPath }),
                  )
                : fakeOutcome(113);
            }
            return fakeOutcome(0);
          },
        })
      ).mode,
    ).toBe('bootstrapped');

    expect(
      (
        await stopLaunchdAgent({
          domain,
          label,
          plistPath,
          runLaunchctl: async () => fakeOutcome(113),
        })
      ).wasLoaded,
    ).toBe(false);

    await expect(
      stopLaunchdAgent({
        domain,
        label,
        plistPath,
        runLaunchctl: async () =>
          fakeOutcome(
            0,
            fakePrint({
              service,
              state: 'running',
              path: '/Library/LaunchAgents/other.plist',
            }),
          ),
      }),
    ).rejects.toThrow(LaunchdAgentRefusal);

    let stopped = false;
    expect(
      (
        await stopLaunchdAgent({
          domain,
          label,
          plistPath,
          sleep: async () => {},
          runLaunchctl: async (args) => {
            if (args[0] === 'bootout') {
              stopped = true;
              return fakeOutcome(0);
            }
            return stopped
              ? fakeOutcome(113)
              : fakeOutcome(0, fakePrint({ service, state: 'running', path: plistPath }));
          },
        })
      ).wasLoaded,
    ).toBe(true);
  });

  test('inspects running/exited/failed/spawn-failed/unloaded agents and what their processes take', async () => {
    const plistPath =
      '/Users/fixture-user/Library/LaunchAgents/com.stitchdevkit.dev.job.plist';
    const service = 'gui/501/com.stitchdevkit.dev.job';
    const inspectWith = (outcome: CommandOutcome) =>
      inspectLaunchdAgent({
        domain: 'gui/501',
        label: 'com.stitchdevkit.dev.job',
        runLaunchctl: async () => outcome,
        readProcessMetrics: async () => ({
          memoryCurrentBytes: 65_536,
          startedAt: '2026-12-11T07:00:00.000Z',
          cpuUsageNSec: 1_230_000_000,
        }),
      });

    const running = await inspectWith(
      fakeOutcome(
        0,
        fakePrint({ service, state: 'running', pid: 4242, path: plistPath }),
      ),
    );
    expect(
      launchdSnapshotToUnitSnapshot('job.service', plistPath, true, running),
    ).toEqual({
      unit: 'job.service',
      loadState: 'loaded',
      activeState: 'active',
      subState: 'running',
      result: 'success',
      fragmentPath: plistPath,
      mainPid: 4242,
      memoryCurrentBytes: 65_536,
    });

    const exited = await inspectWith(
      fakeOutcome(
        0,
        fakePrint({ service, state: 'not running', lastExitCode: '0', path: plistPath }),
      ),
    );
    expect(
      launchdSnapshotToUnitSnapshot('job.service', plistPath, true, exited, 'job'),
    ).toMatchObject({
      activeState: 'active',
      subState: 'exited',
      result: 'success',
    });
    expect(
      launchdSnapshotToUnitSnapshot('api.service', plistPath, true, exited, 'service'),
    ).toMatchObject({
      activeState: 'inactive',
      subState: 'dead',
      result: 'success',
    });

    const signaled = await inspectWith(
      fakeOutcome(
        0,
        `${service} = {\n\tstate = not running\n\tlast terminating signal = Killed: 9\n\tpath = ${plistPath}\n}\n`,
      ),
    );
    expect(signaled.lastTerminatingSignal).toBe('Killed: 9');
    expect(
      launchdSnapshotToUnitSnapshot('api.service', plistPath, true, signaled, 'service'),
    ).toMatchObject({
      activeState: 'failed',
      subState: 'failed',
      result: 'signal',
    });

    const failed = await inspectWith(
      fakeOutcome(
        0,
        fakePrint({
          service,
          state: 'waiting',
          lastExitCode: '78: EX_CONFIG',
          path: plistPath,
        }),
      ),
    );
    expect(failed.lastExitCode).toBe(78);
    expect(
      launchdSnapshotToUnitSnapshot('job.service', plistPath, true, failed),
    ).toMatchObject({
      activeState: 'failed',
      subState: 'failed',
      result: 'exit-code',
    });

    const spawnFailed = await inspectWith(
      fakeOutcome(
        0,
        fakePrint({
          service,
          state: 'waiting',
          jobState: 'spawn failed',
          path: plistPath,
        }),
      ),
    );
    expect(
      launchdSnapshotToUnitSnapshot('job.service', plistPath, true, spawnFailed),
    ).toMatchObject({ activeState: 'failed', subState: 'failed', result: 'exit-code' });

    const unloaded = await inspectWith(fakeOutcome(113));
    expect(
      launchdSnapshotToUnitSnapshot('job.service', plistPath, false, unloaded),
    ).toMatchObject({
      loadState: 'not-found',
      activeState: 'inactive',
      subState: 'dead',
    });

    const NOTHING = { memoryCurrentBytes: null, startedAt: null, cpuUsageNSec: null };
    const row = {
      pid: 7,
      parent: 1,
      memoryBytes: 40,
      cpuMs: 1_230,
      runsMs: 5_000,
      name: 'job',
    };
    const started = Date.parse('2026-12-11T07:15:42.987Z');
    const table = new Map<number, ProcessRow>([
      [7, { ...row, startedAt: started }],
      [8, { ...row, pid: 8, parent: 7, memoryBytes: 2 }],
      [9, { ...row, pid: 9, memoryBytes: null, cpuMs: null, runsMs: null }],
    ]);
    const metricsOf = (pid: number) => readLaunchdProcessMetrics(pid, async () => table);
    expect(await metricsOf(7)).toEqual({
      memoryCurrentBytes: 42,
      startedAt: '2026-12-11T07:15:42.000Z',
      cpuUsageNSec: 1_230_000_000,
    });
    /* `ps` says only for how long it runs. */
    const told = Date.parse((await metricsOf(8)).startedAt ?? '');
    expect(Math.abs(Date.now() - 5_000 - told)).toBeLessThan(2_000);
    expect([await metricsOf(9), await metricsOf(10)]).toEqual([NOTHING, NOTHING]);
    expect(
      await readLaunchdProcessMetrics(7, async () => {
        throw new Error('process-list-unavailable');
      }),
    ).toEqual(NOTHING);
  });

  test('reads bounded log tails, refuses log symlinks, and parses darwin lsof listening TCP ports', async () => {
    const dir = await tempRoot('launchd-logs');
    const logPath = path.join(dir, 'service.log');
    expect(await readLaunchdLogTail(logPath, 5)).toBe('');
    await writeFile(logPath, 'line1\nline2\nline3\nline4\n');
    expect(await readLaunchdLogTail(logPath, 2)).toBe('line3\nline4\n');
    const linkLog = path.join(dir, 'link.log');
    await symlink(logPath, linkLog);
    await expect(readLaunchdLogTail(linkLog, 2)).rejects.toThrow(LaunchdAgentRefusal);

    const lsofSample = [
      'COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
      'bun     1000 dev    14u  IPv4 0x1234      0t0  TCP 127.0.0.1:3000 (LISTEN)',
      'bun     1001 dev    15u  IPv6 0x1235      0t0  TCP [::1]:5432 (LISTEN)',
      'node    1002 dev    16u  IPv4 0x1236      0t0  TCP *:8080 (LISTEN)',
      'node    1002 dev    17u  IPv6 0x1237      0t0  TCP [::]:3000 (LISTEN)',
      'node    1002 dev    18u  IPv4 0x1238      0t0  TCP 127.0.0.1:3000->127.0.0.1:50123 (ESTABLISHED)',
    ].join('\n');
    expect(parseLsofListeningPorts(lsofSample)).toEqual([3000, 5432, 8080]);

    let queriedPids: readonly number[] = [];
    const ports = await readProcessTreeListeningPortsDarwin(1000, {
      readPsTable: async () => '1 0\n1000 1\n1001 1000\n1002 1001\n9999 1\n',
      runLsof: async (pids) => {
        queriedPids = pids;
        return { exitCode: 0, stdout: lsofSample };
      },
    });
    expect(queriedPids).toEqual([1000, 1001, 1002]);
    expect(ports).toEqual([3000, 5432, 8080]);
    expect(
      await readProcessTreeListeningPortsDarwin(4242, {
        readPsTable: async () => '1 0\n1000 1\n',
        runLsof: async () => {
          throw new Error('must not call lsof when root pid is gone');
        },
      }),
    ).toEqual([]);
  });

  test('configures DevStandHostDriver darwin defaults, root guard, host guard, and identity', async () => {
    const darwinDriver = createDefaultDevStandHostDriver({
      platform: 'darwin',
      homeDir: '/Users/fixture-user',
      effectiveUid: () => 501,
      previewIdentity: () => ({ user: 'fixture-user', group: 'staff' }),
    });
    expect(darwinDriver.launchdAgentsDir).toEndWith(
      'Users/fixture-user/Library/LaunchAgents',
    );
    expect(darwinDriver.launchdLogRoot).toEndWith(
      'Users/fixture-user/Library/Application Support/StitchDevKit/apps/logs',
    );
    expect(() => assertRootForSystemUnitDir(darwinDriver, 'up')).not.toThrow();
    expect(() => assertSupportedHost(darwinDriver, 'up')).not.toThrow();
    expect(() =>
      assertSupportedHost(createDefaultDevStandHostDriver({ platform: 'linux' }), 'up'),
    ).not.toThrow();
    expect(() =>
      assertSupportedHost(createDefaultDevStandHostDriver({ platform: 'win32' }), 'up'),
    ).toThrow('dev-stand-linux-required');

    const identity = await resolveDevStandIdentity({
      canonicalRepoRoot: '/Users/fixture-user/repo',
      driver: darwinDriver,
    });
    expect(identity.user).toBe('fixture-user');
    expect(identity.uid).toBe(501);
    expect(identity.gid).toBeGreaterThanOrEqual(0);
  });

  test('accepts bootout exit 3 (ESRCH), fails closed on print errors, and avoids double kickstart on spawning/exited', async () => {
    const domain = 'gui/501';
    const label = 'com.stitchdevkit.dev.edge';
    const plistPath =
      '/Users/fixture-user/Library/LaunchAgents/com.stitchdevkit.dev.edge.plist';
    const service = `${domain}/${label}`;

    // bootout returning macOS ESRCH (3) succeeds once waitUntilLaunchdReleased observes 113
    let bootedOut = false;
    const stopRes = await stopLaunchdAgent({
      domain,
      label,
      plistPath,
      sleep: async () => {},
      runLaunchctl: async (args) => {
        if (args[0] === 'bootout') {
          bootedOut = true;
          return fakeOutcome(3, '', 'Boot-out failed: 3: No such process');
        }
        return bootedOut
          ? fakeOutcome(113)
          : fakeOutcome(0, fakePrint({ service, state: 'running', path: plistPath }));
      },
    });
    expect(stopRes.wasLoaded).toBe(true);

    // Non-113 print failure fails closed instead of silently bootstrapping
    await expect(
      loadAndStartLaunchdAgent({
        domain,
        label,
        plistPath,
        runLaunchctl: async () => fakeOutcome(1, '', 'permission denied'),
      }),
    ).rejects.toThrow(LaunchdAgentRefusal);
    await expect(
      restartLaunchdAgent({
        domain,
        label,
        plistPath,
        runLaunchctl: async () => fakeOutcome(1, '', 'permission denied'),
      }),
    ).rejects.toThrow(LaunchdAgentRefusal);

    // startNow: true skips kickstart when postPrint reports spawning or already exited
    const calls: string[][] = [];
    let printCount = 0;
    const spawningRes = await loadAndStartLaunchdAgent({
      domain,
      label,
      plistPath,
      startNow: true,
      runLaunchctl: async (args) => {
        calls.push([...args]);
        if (args[0] === 'print') {
          printCount += 1;
          return printCount === 1
            ? fakeOutcome(113)
            : fakeOutcome(0, fakePrint({ service, state: 'spawning', path: plistPath }));
        }
        return fakeOutcome(0);
      },
    });
    expect(spawningRes.kickstarted).toBe(false);
    expect(calls.some((args) => args[0] === 'kickstart')).toBe(false);
  });

  test('maps xpcproxy and spawn scheduled as starting, parses runs, and settles bootstrap/kickstart transitions while failing fast on crashes', async () => {
    const domain = 'gui/501';
    const label = 'com.stitchdevkit.dev.xpc';
    const plistPath =
      '/Users/fixture-user/Library/LaunchAgents/com.stitchdevkit.dev.xpc.plist';
    const service = `${domain}/${label}`;

    expect(isLaunchdStartingState('spawning')).toBe(true);
    expect(isLaunchdStartingState('xpcproxy')).toBe(true);
    expect(isLaunchdStartingState('spawn scheduled')).toBe(true);
    expect(isLaunchdStartingState('running')).toBe(false);
    expect(isLaunchdStartingState('not running')).toBe(false);
    expect(isLaunchdStartingState(null)).toBe(false);

    const xpcOutput = fakePrint({
      service,
      state: 'xpcproxy',
      runs: 2,
      pid: 67087,
      lastExitCode: '0',
      lastTerminatingSignal: 'Terminated: 15',
      path: plistPath,
    });
    expect(parseLaunchctlPrint(xpcOutput).runs).toBe(2);

    const noMetrics = async () => ({
      memoryCurrentBytes: null,
      startedAt: null,
      cpuUsageNSec: null,
    });
    for (const startingState of ['xpcproxy', 'spawn scheduled']) {
      const inspected = await inspectLaunchdAgent({
        domain,
        label,
        readProcessMetrics: noMetrics,
        runLaunchctl: async () =>
          fakeOutcome(
            0,
            fakePrint({
              service,
              state: startingState,
              runs: 2,
              pid: 67087,
              lastExitCode: '0',
              path: plistPath,
            }),
          ),
      });
      expect(inspected.runs).toBe(2);
      expect(
        launchdSnapshotToUnitSnapshot('api.service', plistPath, true, inspected),
      ).toMatchObject({
        activeState: 'activating',
        subState: 'start',
        mainPid: 67087,
      });

      // startNow: true skips double kickstart when postPrint reports xpcproxy or spawn scheduled
      let prints = 0;
      const startCalls: string[][] = [];
      const loadRes = await loadAndStartLaunchdAgent({
        domain,
        label,
        plistPath,
        startNow: true,
        runLaunchctl: async (args) => {
          startCalls.push([...args]);
          if (args[0] === 'print') {
            prints += 1;
            return prints === 1
              ? fakeOutcome(113)
              : fakeOutcome(
                  0,
                  fakePrint({ service, state: startingState, path: plistPath }),
                );
          }
          return fakeOutcome(0);
        },
      });
      expect(loadRes.kickstarted).toBe(false);
      expect(startCalls.some((args) => args[0] === 'kickstart')).toBe(false);
    }

    // restartLaunchdAgent returns previousPid and previousRuns from pre-kickstart print
    const restartRes = await restartLaunchdAgent({
      domain,
      label,
      plistPath,
      runLaunchctl: async (args) =>
        args[0] === 'print'
          ? fakeOutcome(
              0,
              fakePrint({
                service,
                state: 'running',
                runs: 3,
                pid: 60166,
                path: plistPath,
              }),
            )
          : fakeOutcome(0),
    });
    expect(restartRes).toMatchObject({
      mode: 'kickstarted',
      previousPid: 60166,
      previousRuns: 3,
    });

    // waitForLaunchdStartSettlement (bootstrap): waits across not running -> spawn scheduled -> xpcproxy -> running
    let clockMs = 1_000;
    const bootstrapSequence = [
      fakePrint({ service, state: 'not running', path: plistPath }),
      fakePrint({ service, state: 'spawn scheduled', runs: 1, path: plistPath }),
      fakePrint({ service, state: 'xpcproxy', runs: 1, pid: 67087, path: plistPath }),
      fakePrint({ service, state: 'running', runs: 1, pid: 67087, path: plistPath }),
    ];
    let bootIdx = 0;
    let bootSleeps = 0;
    const settledBoot = await waitForLaunchdStartSettlement({
      domain,
      label,
      mode: 'bootstrap',
      readProcessMetrics: noMetrics,
      now: () => new Date(clockMs),
      sleep: async (ms) => {
        bootSleeps += 1;
        clockMs += ms;
      },
      runLaunchctl: async () => {
        const out =
          bootstrapSequence[Math.min(bootIdx, bootstrapSequence.length - 1)] ?? '';
        bootIdx += 1;
        return fakeOutcome(0, out);
      },
    });
    expect(settledBoot.state).toBe('running');
    expect(settledBoot.pid).toBe(67087);
    expect(bootSleeps).toBe(3);

    // Negative control (bootstrap): immediate non-zero crash returns on first poll with 0 sleeps
    let crashSleeps = 0;
    const crashedBoot = await waitForLaunchdStartSettlement({
      domain,
      label,
      mode: 'bootstrap',
      readProcessMetrics: noMetrics,
      now: () => new Date(clockMs),
      sleep: async () => {
        crashSleeps += 1;
      },
      runLaunchctl: async () =>
        fakeOutcome(
          0,
          fakePrint({
            service,
            state: 'not running',
            runs: 1,
            lastExitCode: '42',
            path: plistPath,
          }),
        ),
    });
    expect(crashedBoot.lastExitCode).toBe(42);
    expect(crashSleeps).toBe(0);

    // waitForLaunchdStartSettlement (kickstart): waits past old runs=1 not running + Terminated: 15 -> runs=2 xpcproxy -> running
    const kickstartSequence = [
      fakePrint({
        service,
        state: 'not running',
        runs: 1,
        lastExitCode: '0',
        lastTerminatingSignal: 'Terminated: 15',
        path: plistPath,
      }),
      fakePrint({
        service,
        state: 'xpcproxy',
        runs: 2,
        pid: 60612,
        lastExitCode: '0',
        path: plistPath,
      }),
      fakePrint({
        service,
        state: 'running',
        runs: 2,
        pid: 60612,
        lastExitCode: '0',
        path: plistPath,
      }),
    ];
    let kickIdx = 0;
    let kickSleeps = 0;
    const settledKick = await waitForLaunchdStartSettlement({
      domain,
      label,
      mode: 'kickstart',
      previousPid: 60166,
      previousRuns: 1,
      readProcessMetrics: noMetrics,
      now: () => new Date(clockMs),
      sleep: async (ms) => {
        kickSleeps += 1;
        clockMs += ms;
      },
      runLaunchctl: async () => {
        const out =
          kickstartSequence[Math.min(kickIdx, kickstartSequence.length - 1)] ?? '';
        kickIdx += 1;
        return fakeOutcome(0, out);
      },
    });
    expect(settledKick.state).toBe('running');
    expect(settledKick.pid).toBe(60612);
    expect(kickSleeps).toBe(2);

    // Negative control (kickstart): new run (runs=2) crashing with exit 1 fails fast immediately
    let kickCrashSleeps = 0;
    const crashedKick = await waitForLaunchdStartSettlement({
      domain,
      label,
      mode: 'kickstart',
      previousPid: 60166,
      previousRuns: 1,
      readProcessMetrics: noMetrics,
      now: () => new Date(clockMs),
      sleep: async () => {
        kickCrashSleeps += 1;
      },
      runLaunchctl: async () =>
        fakeOutcome(
          0,
          fakePrint({
            service,
            state: 'not running',
            runs: 2,
            lastExitCode: '1',
            path: plistPath,
          }),
        ),
    });
    expect(crashedKick.lastExitCode).toBe(1);
    expect(kickCrashSleeps).toBe(0);
  });
});
