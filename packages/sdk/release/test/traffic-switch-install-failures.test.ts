import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { runFiniteCommand } from '../../src/command.ts';
import { applyTrafficSwitchNode } from '../src/traffic-switch/node-install.ts';
import { hostTrafficSwitchServiceProbe } from '../src/traffic-switch/node-service-state.ts';
import { TrafficSwitchInstallRefusal } from '../src/traffic-switch/node-systemctl.ts';
import { trafficSwitchAssets } from './fixtures/traffic-switch-node.ts';
import {
  installedStandInNode,
  refused,
  standInNodeWithChangedUnits,
  systemctlFailing,
} from './fixtures/traffic-switch-stand-in-node.ts';

/*
 * What the installer does when something under it fails: a unit it cannot read stops the update
 * before anything is written, a failure that is not one of its refusals is rolled back like one,
 * an update that held has its restart count reset, and `systemctl show` that does not answer in
 * full is refused rather than read as a count of zero.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const asset = trafficSwitchAssets(roots);
const SERVICE = 'devkit-switch.service';

beforeAll(async () => {
  await Promise.all([asset('installed'), asset('next')]);
}, 300_000);

async function changedNode(version?: string) {
  const node = await standInNodeWithChangedUnits(
    roots,
    await asset('installed'),
    version,
  );
  afterAll(node.stop);
  return node;
}

test('a unit file that is a directory stops the update by name before anything is written', async () => {
  const { layout, installed } = await installedStandInNode(
    roots,
    await asset('installed'),
  );
  const socketUnit = await readFile(layout.socketUnitFile);
  await rm(layout.serviceUnitFile);
  await mkdir(layout.serviceUnitFile);
  const systemctl = systemctlFailing({});
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      systemctl: systemctl.systemctl,
    }),
  );
  expect(failure.code).toBe('traffic-switch-unit-unreadable');
  expect(failure.message).toContain(layout.serviceUnitFile);
  expect(failure.message).toContain('EISDIR');
  expect(systemctl.calls).toEqual([]);
  expect((await readFile(layout.socketUnitFile)).equals(socketUnit)).toBeTrue();
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
});

test('a unit file the installer may not read stops the update by name before anything is read past it', async () => {
  const modules = {
    install: path.resolve(import.meta.dir, '../src/traffic-switch/node-install.ts'),
    standIn: path.resolve(import.meta.dir, 'fixtures/traffic-switch-stand-in-node.ts'),
  };
  /*
   * Root reads past a mode of 000, so the refusal is met by an account without root. The units are
   * read before the asset, so the asset here is a name nothing reads.
   */
  const outcome = await runUnprivileged(`
    import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
    import { applyTrafficSwitchNode } from ${JSON.stringify(modules.install)};
    import { installedStandInNode, systemctlFailing } from ${JSON.stringify(modules.standIn)};
    let made = 0;
    const roots = async (prefix) => {
      const dir = process.cwd() + '/' + prefix + (made++);
      await mkdir(dir, { recursive: true });
      return dir;
    };
    const binary = process.cwd() + '/installed-binary';
    await writeFile(binary, 'installed');
    const { layout } = await installedStandInNode(roots, { path: binary, sha256: '', version: 'installed' });
    const socketUnit = await readFile(layout.socketUnitFile);
    await chmod(layout.serviceUnitFile, 0o000);
    const systemctl = systemctlFailing({});
    const code = await applyTrafficSwitchNode({
      layout,
      asset: { path: process.cwd() + '/never-read', sha256: '0'.repeat(64), version: 'next' },
      systemctl: systemctl.systemctl,
    }).then(() => null, (error) => [error.code ?? null, String(error.message).includes('EACCES')]);
    const mode = (await stat(layout.serviceUnitFile)).mode & 0o777;
    const socketKept = (await readFile(layout.socketUnitFile)).equals(socketUnit);
    await chmod(layout.serviceUnitFile, 0o644);
    console.log(JSON.stringify({ code, calls: systemctl.calls, mode, socketKept }));
  `);
  expect(outcome).toEqual({
    code: ['traffic-switch-unit-unreadable', true],
    calls: [],
    mode: 0,
    socketKept: true,
  });
});

test('a failure that is not a refusal of the installer is rolled back like one, and then said as it was', async () => {
  const { layout, installed, socketUnit } = await changedNode();
  const calls: string[] = [];
  const failure = new Error('spawn systemctl ENOENT');
  let first = true;
  const systemctl = async (args: readonly string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'daemon-reload' && first) {
      first = false;
      throw failure;
    }
  };
  const thrown = await applyTrafficSwitchNode({
    layout,
    asset: await asset('next'),
    systemctl,
    answerTimeoutMs: 1_000,
  }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(thrown).toBe(failure);
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
  expect((await readFile(layout.socketUnitFile)).equals(socketUnit)).toBeTrue();
  /* The units were written and taken back; nothing was restarted, so the running switch is left alone. */
  expect(calls).toEqual(['daemon-reload', 'daemon-reload']);
});

test('an update whose first write fails changed nothing, and leaves the running switch alone', async () => {
  const modules = {
    install: path.resolve(import.meta.dir, '../src/traffic-switch/node-install.ts'),
    standIn: path.resolve(import.meta.dir, 'fixtures/traffic-switch-stand-in-node.ts'),
    layout: path.resolve(import.meta.dir, '../src/traffic-switch/node-layout.ts'),
  };
  /*
   * Root writes past a mode of 555, so the failure is met by an account without root: the units
   * are to change, their directory refuses the first write, and nothing was written or restarted.
   * The binary stays the installed one, so no self-check runs it.
   */
  const outcome = await runUnprivileged(`
    import { createHash } from 'node:crypto';
    import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
    import path from 'node:path';
    import { applyTrafficSwitchNode } from ${JSON.stringify(modules.install)};
    import { installedStandInNode, systemctlFailing } from ${JSON.stringify(modules.standIn)};
    import { TRAFFIC_SWITCH_POLICY_SCHEMA } from ${JSON.stringify(modules.layout)};
    let made = 0;
    const roots = async (prefix) => {
      const dir = process.cwd() + '/' + prefix + (made++);
      await mkdir(dir, { recursive: true });
      return dir;
    };
    const binary = process.cwd() + '/installed-binary';
    await copyFile('/bin/true', binary);
    await chmod(binary, 0o755);
    const sha256 = createHash('sha256').update(await readFile(binary)).digest('hex');
    const asset = { path: binary, sha256, version: 'installed' };
    const { layout } = await installedStandInNode(roots, asset);
    await writeFile(layout.policyFile, JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39258' }));
    const socketUnit = await readFile(layout.socketUnitFile);
    const units = path.dirname(layout.socketUnitFile);
    await chmod(units, 0o555);
    const systemctl = systemctlFailing({});
    const code = await applyTrafficSwitchNode({ layout, asset, systemctl: systemctl.systemctl, answerTimeoutMs: 1000 })
      .then(() => null, (error) => [error.code ?? null, String(error.message).includes('nothing was changed'), String(error.message).includes('EACCES')]);
    await chmod(units, 0o755);
    const socketKept = (await readFile(layout.socketUnitFile)).equals(socketUnit);
    console.log(JSON.stringify({ code, calls: systemctl.calls, socketKept }));
  `);
  expect(outcome).toEqual({
    code: ['traffic-switch-unchanged', true, true],
    calls: [],
    socketKept: true,
  });
});

test('a handover that cannot be prepared changes nothing: no restart, no rollback, and the update says so', async () => {
  const { layout, installed } = await installedStandInNode(
    roots,
    await asset('installed'),
  );
  const calls: string[] = [];
  const systemctl = async (args: readonly string[]) => {
    calls.push(args.join(' '));
  };
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      systemctl,
      journal: {
        mark: async () => {
          throw new Error('journal is not readable');
        },
        after: async () => [],
      },
      answerTimeoutMs: 1_000,
    }),
  );
  expect(failure.code).toBe('traffic-switch-unchanged');
  expect(failure.message).toContain('nothing was changed');
  expect(failure.message).toContain('journal is not readable');
  expect(failure.message).not.toContain('may serve no traffic');
  expect(calls).toEqual([]);
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
});

test('a failure that is not a refusal after the handover was asked for is rolled back, binary and restart included', async () => {
  const { layout, installed } = await installedStandInNode(
    roots,
    await asset('installed'),
  );
  const calls: string[] = [];
  const failure = new Error('spawn systemctl ENOENT');
  const systemctl = async (args: readonly string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'reload-or-restart') throw failure;
  };
  const thrown = await applyTrafficSwitchNode({
    layout,
    asset: await asset('next'),
    systemctl,
    journal: { mark: async () => null, after: async () => [] },
    answerTimeoutMs: 1_000,
  }).then(
    () => null,
    (error: unknown) => error,
  );
  /* The reload may have started the new binary, so the previous one is put back and restarted. */
  expect(thrown).toBeInstanceOf(TrafficSwitchInstallRefusal);
  expect(String(thrown)).toContain('traffic-switch-rollback-failed');
  expect(calls).toEqual([`reload-or-restart ${SERVICE}`, `restart ${SERVICE}`]);
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
});

test('an update that held resets the restart count, and one whose count cannot be reset says so and stands', async () => {
  const probe = async () => ({
    activeState: 'active',
    mainPid: 4242,
    restarts: 2,
  });
  const update = async (fails: Record<string, number>) => {
    const { layout } = await changedNode('next');
    const systemctl = systemctlFailing(fails);
    const outcome = await applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      systemctl: systemctl.systemctl,
      probe,
      observeMs: 300,
      answerTimeoutMs: 2_000,
    });
    return { outcome, calls: systemctl.calls };
  };
  const held = await update({});
  expect(held.outcome).toEqual({ action: 'updated', version: 'next' });
  expect(held.calls.at(-1)).toBe(`reset-failed ${SERVICE}`);
  const kept = await update({ [`reset-failed ${SERVICE}`]: 1 });
  expect(kept.outcome.action).toBe('updated');
  expect(kept.outcome.note).toContain(
    "its restart count still holds the previous binary's",
  );
  expect(kept.outcome.note).toContain('stand-in failure');
});

test('systemctl show that does not answer in full is refused, never read as a count of zero', async () => {
  const encoder = new TextEncoder();
  const asked: string[][] = [];
  const answering =
    (exitCode: number, stdout: string): typeof runFiniteCommand =>
    async (spec) => {
      asked.push([...spec.argv]);
      return {
        exitCode,
        signal: null,
        descendantsStopped: false,
        stdout: encoder.encode(stdout),
        stderr: encoder.encode(exitCode === 0 ? '' : 'Failed to connect to bus'),
      };
    };
  const full = 'ActiveState=active\nMainPID=4242\nNRestarts=4\n';
  const read = (exitCode: number, stdout: string) =>
    hostTrafficSwitchServiceProbe(answering(exitCode, stdout))(SERVICE).then(
      (state) => state,
      (error: unknown) => {
        if (error instanceof TrafficSwitchInstallRefusal) return error.code;
        throw error;
      },
    );
  expect(await read(0, full)).toEqual({
    activeState: 'active',
    mainPid: 4242,
    restarts: 4,
  });
  /* Properties every systemd from 247 prints alike: no `--timestamp=` choice, which 251 added `unix` to. */
  expect(asked[0]?.some((argument) => argument.startsWith('--timestamp'))).toBe(false);
  expect(await read(0, 'ActiveState=inactive\nMainPID=0\nNRestarts=0\n')).toEqual({
    activeState: 'inactive',
    mainPid: 0,
    restarts: 0,
  });
  const answers: Array<[number, string]> = [
    [1, full],
    [0, ''],
    [0, full.replace('NRestarts=4\n', '')],
    [0, full.replace('NRestarts=4', 'NRestarts=[not set]')],
    [0, full.replace('MainPID=4242', 'MainPID=')],
    [0, full.replace('ActiveState=active\n', '')],
  ];
  const refusals = await Promise.all(
    answers.map(([exitCode, stdout]) => read(exitCode, stdout)),
  );
  expect(refusals).toEqual(answers.map(() => 'traffic-switch-systemctl-failed'));
});
