import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  adoptProbeUnits,
  type ProbeUnitHost,
  probeLogNamespace,
  removeProbeUnits,
  sweepProbeUnitsOfDeadRuns,
} from './fixtures/probe-units.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const HELPER = path.resolve(import.meta.dir, 'fixtures/probe-units.ts');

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
      'process.exit(0);',
      '',
    ].join('\n'),
  );
  await adoptProbeUnits([own], host);
  await writeFile(path.join(unitDir, own), '[Service]\n');
  await requireProcess([process.execPath, entry], scratch);
  expect(existsSync(path.join(unitDir, left))).toBe(true);

  /* Negative control: while its owner counts as alive, the unit stays and nothing is asked. */
  expect(await sweepProbeUnitsOfDeadRuns(() => true, host)).toEqual([]);
  expect(calls).toEqual([]);
  expect(existsSync(path.join(unitDir, left))).toBe(true);

  /* This process's own unit is never taken, whatever is said about its id. */
  expect(await sweepProbeUnitsOfDeadRuns(() => false, host)).toEqual([left]);
  expect(calls).toEqual([
    `stop -- ${left}`,
    `disable -- ${left}`,
    'daemon-reload',
    `reset-failed -- ${left}`,
  ]);
  expect(existsSync(path.join(unitDir, left))).toBe(false);
  expect(existsSync(path.join(unitDir, own))).toBe(true);

  /* Removed once: the record went with the unit. */
  expect(await sweepProbeUnitsOfDeadRuns(() => false, host)).toEqual([]);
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
  expect(calls).toContain(
    `stop -- systemd-journald@${namespace}.socket systemd-journald-varlink@${namespace}.socket systemd-journald@${namespace}.service`,
  );

  /* Nothing of the namespace left: nothing is stopped for it. */
  calls.length = 0;
  await removeProbeUnits([unit], host);
  expect(calls.some((call) => call.includes('journald'))).toBe(false);
});
