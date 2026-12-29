import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  adoptProbeUnits,
  hostUnitsOutsideProbes,
  type ProbeUnitHost,
  probeLogNamespace,
  removeProbeUnits,
  sweepProbeUnitsOfDeadRuns,
} from './fixtures/probe-units.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const HELPER = path.resolve(import.meta.dir, 'fixtures/probe-units.ts');

test('a concurrent probe can leave without hiding host changes or near misses', () => {
  const host = ['devkit-probe-web.service.d', 'devkit-probe-x.target', 'web.service'];
  const during = [...host, 'devkit-probe-6841ee07-web.service'];
  expect(hostUnitsOutsideProbes(during)).toEqual(host);
  expect(hostUnitsOutsideProbes(host)).toEqual(host);
  expect(hostUnitsOutsideProbes([...during, 'stitchdevkit-agent.service'])).not.toEqual(
    host,
  );
  expect(hostUnitsOutsideProbes(during.slice(1))).not.toEqual(host);
});

/*
 * A native test records each unit it installs with its process before it installs it, so a run
 * killed before its `finally` leaves a record beside the unit. The next process that installs
 * units stops, disables and removes the ones whose process is gone, reloads systemd and forgets
 * their failure; a unit whose process is alive is left to it. The host here is a directory and a
 * `systemctl` that writes down what it was asked, so the test needs no root and no systemd.
 */
test('a probe unit whose process is gone is removed by the next run; a living owner keeps its own', async () => {
  const scratch = await tempRoot('killed-run-units-');
  const unitDir = path.join(scratch, 'units');
  const recordsDir = path.join(scratch, 'records');
  await mkdir(unitDir);
  const calls: string[] = [];
  const host: ProbeUnitHost = {
    unitDir,
    recordsDir,
    systemctl: async (args) => {
      calls.push(args.join(' '));
      return { exitCode: 0, stderr: '' };
    },
  };
  const left = 'devkit-probe-killed-web.service';
  const own = 'devkit-probe-living-web.service';
  const entry = path.join(scratch, 'leaves-a-unit.ts');
  await writeFile(
    entry,
    [
      `import { adoptProbeUnits } from ${JSON.stringify(HELPER)};`,
      `await adoptProbeUnits([${JSON.stringify(left)}], { unitDir: ${JSON.stringify(unitDir)}, recordsDir: ${JSON.stringify(recordsDir)}, systemctl: async () => ({ exitCode: 0, stderr: '' }) });`,
      `await Bun.write(${JSON.stringify(path.join(unitDir, left))}, '[Service]\\n');`,
      /* Killed before its finally: nothing removes the unit. */
      "process.kill(process.pid, 'SIGKILL');",
      '',
    ].join('\n'),
  );
  await adoptProbeUnits([own], host);
  await writeFile(path.join(unitDir, own), '[Service]\n');
  await expect(requireProcess([process.execPath, entry], scratch)).rejects.toThrow(
    'Command terminated by signal: SIGKILL',
  );
  expect(existsSync(path.join(unitDir, left))).toBe(true);

  /* Negative control: while its owner counts as alive, the unit stays and nothing is asked. */
  expect(await sweepProbeUnitsOfDeadRuns(() => true, host)).toEqual([]);
  expect(calls).toEqual([]);
  expect(existsSync(path.join(unitDir, left))).toBe(true);

  /* This process's own unit is never taken, whatever is said about its id. */
  expect(await sweepProbeUnitsOfDeadRuns(() => false, host)).toEqual([left]);
  expect(calls).toEqual([
    `stop -- ${left}`,
    `disable --no-reload -- ${left}`,
    'daemon-reload',
    `reset-failed -- ${left}`,
  ]);
  expect(existsSync(path.join(unitDir, left))).toBe(false);
  expect(existsSync(path.join(unitDir, own))).toBe(true);

  /* Removed once: the record went with the unit. */
  expect(await sweepProbeUnitsOfDeadRuns(() => false, host)).toEqual([]);
});

/*
 * The workers of one run reach their first unit at the same moment, so they sweep together. An
 * orphan is claimed by one of them; the others neither stop it a second time nor trip over a unit
 * file that is already gone. A claim whose sweeper died before it finished is swept by the next.
 */
test("sweepers running side by side remove an orphan once, and a dead sweeper's claim is taken over", async () => {
  const scratch = await tempRoot('parallel-sweep-units-');
  const unitDir = path.join(scratch, 'units');
  const recordsDir = path.join(scratch, 'records');
  await mkdir(unitDir);
  await mkdir(recordsDir, { mode: 0o700 });
  const calls: string[] = [];
  const host: ProbeUnitHost = {
    unitDir,
    recordsDir,
    systemctl: async (args) => {
      calls.push(args.join(' '));
      /* Yields, so the two sweeps interleave the way two processes do. */
      await Promise.resolve();
      return { exitCode: 0, stderr: '' };
    },
  };
  const left = 'devkit-probe-parallel-tick.timer';
  const gone = 2 ** 22 + 1;
  await writeFile(path.join(recordsDir, left), `${gone}\n`);
  await writeFile(path.join(unitDir, left), '[Timer]\n');

  const swept = await Promise.all([
    sweepProbeUnitsOfDeadRuns(() => false, host),
    sweepProbeUnitsOfDeadRuns(() => false, host),
  ]);
  expect(swept.flat()).toEqual([left]);
  expect(calls.filter((call) => call === `stop -- ${left}`)).toHaveLength(1);
  expect(existsSync(path.join(unitDir, left))).toBe(false);
  expect(await readdir(recordsDir)).toEqual([]);

  /* A sweeper that claimed the unit and died: its claim names a process that is gone. */
  const abandoned = 'devkit-probe-abandoned-web.service';
  await writeFile(path.join(recordsDir, `${abandoned}.claim-${gone}`), '');
  await writeFile(path.join(unitDir, abandoned), '[Service]\n');
  /* Negative control: while the claiming sweeper counts as alive, the unit is its own. */
  expect(await sweepProbeUnitsOfDeadRuns(() => true, host)).toEqual([]);
  expect(existsSync(path.join(unitDir, abandoned))).toBe(true);
  expect(await sweepProbeUnitsOfDeadRuns(() => false, host)).toEqual([abandoned]);
  expect(existsSync(path.join(unitDir, abandoned))).toBe(false);
  expect(await readdir(recordsDir)).toEqual([]);
});

test('a stale socket is stopped before its service and transient units belong to systemd', async () => {
  const root = await tempRoot('killed-run-runtime-');
  const calls: string[] = [];
  const host = {
    unitDir: path.join(root, 'units'),
    runtimeDir: path.join(root, 'runtime'),
    transientDir: path.join(root, 'transient'),
    recordsDir: path.join(root, 'records'),
    systemctl: async (args: readonly string[]) => {
      calls.push(args.join(' '));
      return { exitCode: 0, stderr: '' };
    },
  };
  for (const dir of [host.unitDir, host.runtimeDir, host.transientDir, host.recordsDir])
    await mkdir(dir, { mode: 0o700 });
  const socket = 'devkit-probe-switch.socket';
  const service = 'devkit-probe-switch.service';
  const exec = 'devkit-probe-exec-123-0.service';
  for (const unit of [socket, service, exec]) {
    await writeFile(path.join(host.recordsDir, unit), '123\n');
    await writeFile(
      path.join(unit === exec ? host.transientDir : host.runtimeDir, unit),
      '',
    );
  }
  await symlink(path.join(host.runtimeDir, service), path.join(host.unitDir, service));
  const swept = await sweepProbeUnitsOfDeadRuns(() => false, host);
  expect(swept.sort()).toEqual([exec, service, socket].sort());
  expect(calls[0]).toBe(`stop -- ${socket}`);
  expect(calls[1]?.split(' ').slice(2).sort()).toEqual([exec, service]);
  expect(calls.filter((call) => call.startsWith('disable'))).toHaveLength(1);
  expect(calls.find((call) => call.startsWith('disable'))).not.toContain(exec);
  expect(calls.filter((call) => call === 'daemon-reload')).toHaveLength(1);
  expect(await readdir(host.runtimeDir)).toEqual([]);
  expect(await readdir(host.unitDir)).toEqual([]);
  expect(await readdir(host.transientDir)).toEqual([exec]);
  expect(await readdir(host.recordsDir)).toEqual([]);
});

test('a name outside the probe prefix is refused before anything is recorded', async () => {
  const scratch = await tempRoot('probe-unit-refusal-');
  const host: ProbeUnitHost = {
    unitDir: scratch,
    recordsDir: path.join(scratch, 'records'),
    systemctl: async () => ({ exitCode: 0, stderr: '' }),
  };
  await expect(adoptProbeUnits(['nginx.service'], host)).rejects.toThrow(
    'not a probe unit, refused: "nginx.service"',
  );
  expect(existsSync(host.recordsDir)).toBe(false);
});

test('a records directory another account may write is refused, and a record is never seen half written', async () => {
  const scratch = await tempRoot('probe-unit-records-');
  const host: ProbeUnitHost = {
    unitDir: scratch,
    recordsDir: path.join(scratch, 'records'),
    systemctl: async () => ({ exitCode: 0, stderr: '' }),
  };
  await adoptProbeUnits(['devkit-probe-records.service'], host);
  /* The only names in the directory are whole records: the partial name is renamed away. */
  expect(await readdir(host.recordsDir)).toEqual(['devkit-probe-records.service']);
  expect(
    await readFile(path.join(host.recordsDir, 'devkit-probe-records.service'), 'utf8'),
  ).toBe(`${process.pid}\n`);

  await chmod(host.recordsDir, 0o777);
  await expect(sweepProbeUnitsOfDeadRuns(() => false, host)).rejects.toThrow(
    'probe unit records refused',
  );
  await expect(adoptProbeUnits(['devkit-probe-records.service'], host)).rejects.toThrow(
    'probe unit records refused',
  );
});

test("a managed probe unit's journal namespace goes with it: journald's instance, its drop-in and its journal", async () => {
  const scratch = await tempRoot('probe-unit-journal-');
  const unit = 'devkit-probe-journal-api.service';
  const namespace = probeLogNamespace(unit);
  const unitDir = path.join(scratch, 'units');
  const systemdRoot = path.join(scratch, 'systemd');
  const journalRoot = path.join(scratch, 'journal');
  const calls: string[] = [];
  const host: ProbeUnitHost = {
    unitDir,
    recordsDir: path.join(scratch, 'records'),
    journal: {
      systemdRoot,
      journalDirectory: async (name) => path.join(journalRoot, `machine.${name}`),
    },
    systemctl: async (args) => {
      calls.push(args.join(' '));
      return { exitCode: 0, stderr: '' };
    },
  };
  await mkdir(unitDir, { recursive: true });
  await writeFile(path.join(unitDir, unit), '[Service]\n');
  const dropIn = path.join(systemdRoot, `journald@${namespace}.conf.d`);
  const journal = path.join(journalRoot, `machine.${namespace}`);
  /* Another namespace beside it, as the host's own journal sits beside a probe's. */
  const neighbour = path.join(journalRoot, 'machine.devkit-000000000000000000000000');
  for (const directory of [dropIn, journal, neighbour])
    await mkdir(directory, { recursive: true });

  await adoptProbeUnits([unit], host);
  await removeProbeUnits([unit], host);
  expect(existsSync(dropIn)).toBe(false);
  expect(existsSync(journal)).toBe(false);
  expect(existsSync(neighbour)).toBe(true);
  /* The sync instance first and alone: its own stop asks the socket, and would start it again. */
  expect(calls.filter((call) => /^stop .*journald/u.test(call))).toEqual([
    `stop -- systemd-journald-sync@${namespace}.service`,
    `stop -- systemd-journald@${namespace}.socket systemd-journald-varlink@${namespace}.socket systemd-journald@${namespace}.service`,
  ]);

  /* Nothing of the namespace left: nothing is stopped for it. */
  calls.length = 0;
  await removeProbeUnits([unit], host);
  expect(calls.some((call) => call.includes('journald'))).toBe(false);
});
