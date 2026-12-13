import { expect } from 'bun:test';
import { chmod, chown, cp, realpath, rm } from 'node:fs/promises';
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
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { mkdirExactMode, writeFileExactMode } from '../../src/index.ts';
import { createSystemdHostDriver } from '../src/adapters/systemd-host-driver.ts';
import { SystemdScheduleBindingSchema } from '../src/contract/systemd-schedule.ts';
import { parseSystemdSecurity } from '../src/foreign-text/systemd-analyze-security.ts';
import { revisionBoundSystemdUnitArtifactPath } from '../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnits } from '../src/supervisor/systemd-schedule-units.ts';
import { renderServiceConfinement } from '../src/supervisor/systemd-service-confinement.ts';
import { UnitPathHiddenByIsolationRefusal } from '../src/supervisor/unit-hidden-paths.ts';
import { buildNextApp } from './fixtures/next-app.ts';
import { portableVariant } from './fixtures/portable-project.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';
import { freePort } from './fixtures/release-path-host.ts';

/*
 * The three kinds of role a node runs — an API on Bun, a worker that spawns and threads, a Next.js
 * server — started by the host's real systemd as an account without root, each in a unit whose
 * sandbox is the one every release unit now carries. Each answers, and the sandbox is in force:
 * what it forbids fails inside the role. Units carry `devkit-probe-`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('systemd-analyze'),
  ),
);

const API = `
import fs from 'node:fs';
import path from 'node:path';
const state = process.env.STATE;
const attempt = (action) => { try { action(); return 'allowed'; } catch (error) { return error.code ?? String(error); } };
Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => Response.json({
  state: attempt(() => fs.writeFileSync(path.join(state, 'api'), 'written')),
  initProcess: fs.existsSync('/proc/1/status'),
  memoryDevice: fs.existsSync('/dev/mem'),
  nullDevice: fs.existsSync('/dev/null'),
  uuid: crypto.randomUUID().length,
}) });
`;

const WORKER = `
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
const state = process.env.STATE;
const child = Bun.spawnSync(['/bin/sh', '-c', 'echo from-child']);
const childOutput = child.stdout.toString().trim();
const thread = await new Promise((resolve, reject) => {
  const worker = new Worker(path.join(import.meta.dir, 'thread.js'));
  worker.onmessage = (event) => { resolve(event.data); worker.terminate(); };
  worker.onerror = reject;
});
const resolved = (await dns.lookup('localhost')).address;
fs.writeFileSync(path.join(state, 'worker.json'), JSON.stringify({ childOutput, thread, resolved }));
setInterval(() => {}, 1 << 30);
`;

interface Role {
  name: string;
  execStart: string[];
  cwd: string;
  environment: Record<string, string>;
  /** Paths the role writes beside its state, and directories mounted read-only into it. */
  writes?: string[];
  binds?: string[];
}

function unitText(role: Role, state: string): string {
  return [
    '[Unit]',
    `Description=devkit probe ${role.name} under the default isolation profile`,
    '[Service]',
    'Type=simple',
    `User=${PROBE_ACCOUNT.user}`,
    `Group=${PROBE_ACCOUNT.group}`,
    `WorkingDirectory=${role.cwd}`,
    `ExecStart=${role.execStart.join(' ')}`,
    ...Object.entries(role.environment).map(
      ([name, value]) => `Environment=${name}=${value}`,
    ),
    ...(role.binds ?? []).map((bind) => `BindReadOnlyPaths=${bind}`),
    ...renderServiceConfinement({
      policy: undefined,
      afterKill: [],
      memoryMb: 1024,
      cpuPercent: 100,
      stateRoot: state,
      directories: role.writes ?? [],
      log: 'journal',
    }),
    '',
  ].join('\n');
}

nativeTest(
  'an API, a worker and a Next.js server run as an account without root in the default profile, and the profile holds',
  async () => {
    /* Outside `/tmp`: the unit's `/tmp` is its own (`PrivateTmp`), where this directory is not. */
    const root = await roots.under('/run', 'devkit-probe-runtime-');
    await chmod(root, 0o755);
    const state = path.join(root, 'state');
    await mkdirExactMode(state, { mode: 0o755, recursive: false });
    await chown(state, PROBE_ACCOUNT.uid, PROBE_ACCOUNT.uid);
    for (const [file, source] of Object.entries({
      'api.js': API,
      'worker.js': WORKER,
      'thread.js': 'postMessage(6 * 7);\n',
    }))
      await writeFileExactMode(path.join(root, file), source, { mode: 0o644 });

    /* The Next application is built with the workspace's own install, which the role reads in place. */
    const built = await roots('next-build-');
    await buildNextApp(built);
    const next = path.join(root, 'next');
    await cp(built, next, { recursive: true, verbatimSymlinks: true });
    const installed = await realpath(path.join(built, 'node_modules'));
    await rm(path.join(next, 'node_modules'), { force: true });
    await mkdirExactMode(path.join(next, 'node_modules'), {
      mode: 0o755,
      recursive: false,
    });
    await runProcess(['chmod', '-R', 'a+rX', next], '/');

    const bun = await realpath(process.execPath);
    const ports = { api: freePort(), next: freePort() };
    const tag = crypto.randomUUID().slice(0, 8);
    const unit = (name: string) => `devkit-probe-iso-${name}-${tag}.service`;
    const roles: Role[] = [
      {
        name: 'api',
        execStart: [bun, path.join(root, 'api.js')],
        cwd: root,
        environment: { STATE: state, PORT: String(ports.api) },
      },
      {
        name: 'worker',
        execStart: [bun, path.join(root, 'worker.js')],
        cwd: root,
        environment: { STATE: state },
      },
      {
        name: 'next',
        execStart: [
          bun,
          path.join(next, 'node_modules/next/dist/bin/next'),
          'start',
          '--hostname',
          '127.0.0.1',
          '--port',
          String(ports.next),
        ],
        cwd: next,
        environment: {
          DEVKIT_RELEASE_SHA: tag,
          NEXT_TELEMETRY_DISABLED: '1',
          HOME: state,
        },
        writes: [path.join(next, '.next')],
        binds: [`${installed}:${path.join(next, 'node_modules')}`],
      },
    ];
    const units = roles.map((role) => unit(role.name));
    await adoptProbeUnits(units);
    try {
      for (const role of roles)
        await writeFileExactMode(
          `/etc/systemd/system/${unit(role.name)}`,
          unitText(role, state),
          {
            mode: 0o644,
          },
        );
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await runProcess(['systemctl', 'daemon-reload'], '/')).exitCode).toBe(0);
        const state = await runProcess(
          [
            'systemctl',
            'show',
            '-p',
            'LoadState',
            '-p',
            'NeedDaemonReload',
            '--',
            ...units,
          ],
          '/',
        );
        const lines = state.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        const loadedCount = lines.filter((line) => line === 'LoadState=loaded').length;
        const staleCount = lines.filter((line) => line === 'NeedDaemonReload=yes').length;
        if (loadedCount === units.length && staleCount === 0) break;
      }
      /*
       * systemd has answered a start that followed a clean `NeedDaemonReload=no` with a warning
       * that a unit changed on disk, while the other native tests reloaded the manager beside this
       * one. Starting a started unit changes nothing, so the start is asked again after another
       * reload until it is clean, and the last answer is the one held to exit 0 and no output.
       */
      let started = await runProcess(['systemctl', 'start', '--', ...units], '/');
      for (let attempt = 0; attempt < 3 && started.stderr !== ''; attempt += 1) {
        expect((await runProcess(['systemctl', 'daemon-reload'], '/')).exitCode).toBe(0);
        started = await runProcess(['systemctl', 'start', '--', ...units], '/');
      }
      expect({ exitCode: started.exitCode, stderr: started.stderr }).toEqual({
        exitCode: 0,
        stderr: '',
      });

      const answered = async (port: number, route: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${route}`).catch(
          () => null,
        );
        return response?.ok ? response : null;
      };
      /*
       * What the role itself printed, and how systemd says it ended. `-u` also matches the
       * manager's lines about the unit, and every `daemon-reload` of a parallel test adds a
       * warning about `User=nobody`, so forty of those once filled the whole excerpt.
       */
      const journal = async (name: string) => {
        const printed = await runProcess(
          [
            'journalctl',
            `_SYSTEMD_UNIT=${unit(name)}`,
            '-n',
            '40',
            '-o',
            'cat',
            '--no-pager',
          ],
          '/',
        );
        const ended = await runProcess(
          ['systemctl', 'show', '-p', 'Result', '-p', 'ExecMainStatus', '--', unit(name)],
          '/',
        );
        return `${printed.stdout}${ended.stdout}`;
      };

      await until(
        async () => (await answered(ports.api, '/')) !== null,
        60_000,
        'the API answers',
      ).catch(async (error: unknown) => {
        throw new Error(`${String(error)}\n${await journal('api')}`);
      });
      const api = await (await fetch(`http://127.0.0.1:${ports.api}/`)).json();
      expect(api).toEqual({
        state: 'allowed',
        initProcess: false,
        memoryDevice: false,
        nullDevice: true,
        uuid: 36,
      });

      await until(
        async () => Bun.file(path.join(state, 'worker.json')).exists(),
        60_000,
        'the worker wrote its result',
      ).catch(async (error: unknown) => {
        throw new Error(`${String(error)}\n${await journal('worker')}`);
      });
      expect(await Bun.file(path.join(state, 'worker.json')).json()).toEqual({
        childOutput: 'from-child',
        thread: 42,
        /* Which loopback the host's resolver lists first is the host's; that it resolves is the point. */
        resolved: expect.stringMatching(/^(?:127\.0\.0\.1|::1)$/),
      });

      await until(
        async () => (await answered(ports.next, '/api/identity')) !== null,
        120_000,
        'Next.js answers',
      ).catch(async (error: unknown) => {
        throw new Error(`${String(error)}\n${await journal('next')}`);
      });
      expect(
        await (await fetch(`http://127.0.0.1:${ports.next}/api/identity`)).json(),
      ).toEqual({
        sha: tag,
      });
      expect(await (await fetch(`http://127.0.0.1:${ports.next}/`)).text()).toContain(
        'Real Next stop contract',
      );

      for (const name of units) {
        expect(await unitProperty(name, 'ActiveState')).toBe('active');
        expect(await unitProperty(name, 'ProtectHome')).toBe('read-only');
        expect(await unitProperty(name, 'PrivateDevices')).toBe('yes');
        expect(await unitProperty(name, 'CapabilityBoundingSet')).toBe('');
        expect(await unitProperty(name, 'NRestarts')).toBe('0');
        const security = await runProcess(
          ['systemd-analyze', 'security', '--no-pager', name],
          '/',
          {
            environmentWith: { SYSTEMD_COLORS: '0' },
          },
        );
        const reading = parseSystemdSecurity(security.stdout);
        expect(reading?.exposure ?? Number.NaN).toBeLessThanOrEqual(3);
      }
    } finally {
      await removeProbeUnits(units);
    }
  },
  600_000,
);

/*
 * A release whose root is under `/tmp`, written to the host's real systemd: the unit's own
 * `PrivateTmp=true` would hide it, so the writer refuses it by name and no unit file lands. The
 * same unit under `/run` is written: the refusal is about the hidden place, not every unit.
 */
nativeTest(
  "a release unit whose root its own sandbox hides is refused by the host's writers before a byte is written",
  async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const hiddenRuntimeRoot = await roots('hidden-release-');
    expect(hiddenRuntimeRoot.startsWith('/tmp/')).toBe(true);
    const visibleRuntimeRoot = await roots.under('/run', 'devkit-probe-runtime-');
    const sha = 'b'.repeat(40);
    const binding = SystemdScheduleBindingSchema.parse({
      unit: `devkit-probe-hidden-${tag}.service`,
      launcher: '/usr/local/bin/bun',
      entrypoint: 'dist/sweep.js',
      user: PROBE_ACCOUNT.user,
      group: PROBE_ACCOUNT.group,
      memoryMb: 64,
      cpuPercent: 50,
      run: { schedule: { calendar: '*-*-* 03:00:00' }, timeoutMs: 60_000 },
    });
    const releaseOf = async (runtimeRoot: string) => {
      const project = portableVariant({}, { runtimeRoot });
      const releaseRoot = path.join(runtimeRoot, 'releases', sha);
      const { service } = createScheduledSystemdUnits({
        project,
        releaseSha: sha,
        name: 'sweep',
        binding,
      });
      const artifact = revisionBoundSystemdUnitArtifactPath(releaseRoot, service.unit);
      await mkdirExactMode(path.dirname(artifact), { mode: 0o755, recursive: true });
      await writeFileExactMode(artifact, service.contents, { mode: 0o644 });
      return {
        service,
        context: {
          project,
          sha,
          releaseRoot,
          currentLink: path.join(runtimeRoot, 'current'),
          stateRoot: path.join(runtimeRoot, 'state'),
        },
      };
    };
    const driver = createSystemdHostDriver();
    const installed = `/etc/systemd/system/${binding.unit}`;
    await adoptProbeUnits([binding.unit]);
    try {
      const hidden = await releaseOf(hiddenRuntimeRoot);
      const refusal = (error: unknown) =>
        error instanceof UnitPathHiddenByIsolationRefusal
          ? { code: error.code, directive: error.directive, hiddenRoot: error.hiddenRoot }
          : { thrown: String(error) };
      if (!driver.installUnit || !driver.schedules)
        throw new Error('the host driver installs no units');
      const viaInstall = await driver
        .installUnit(hidden.context, binding.unit, sha256Hex(hidden.service.contents))
        .then(() => ({ installed: true }), refusal);
      const viaSchedules = await driver.schedules
        .writeUnit(binding.unit, new TextEncoder().encode(hidden.service.contents))
        .then(() => ({ installed: true }), refusal);
      for (const outcome of [viaInstall, viaSchedules])
        expect(outcome).toEqual({
          code: 'unit-path-hidden-by-isolation',
          directive: 'PrivateTmp=true',
          hiddenRoot: '/tmp',
        });
      expect(await Bun.file(installed).exists()).toBe(false);

      /* The control: the same unit with its release under `/run` is written. */
      const visible = await releaseOf(visibleRuntimeRoot);
      await driver.schedules.writeUnit(
        binding.unit,
        new TextEncoder().encode(visible.service.contents),
      );
      expect(await Bun.file(installed).text()).toBe(visible.service.contents);
    } finally {
      await removeProbeUnits([binding.unit]);
    }
  },
  120_000,
);
