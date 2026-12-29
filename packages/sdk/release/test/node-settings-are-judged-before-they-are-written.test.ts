import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { HOST_LAYOUT_RECEIPT } from '../src/node/policy/layout.ts';
import type { ReleaseMemorySystemdProbe } from '../src/node/policy/release-memory-contract.ts';
import { runNodeSettingsCli } from '../src/node/settings/cli.ts';
import { readNodeProfile } from '../src/node/settings/node-profile.ts';
import { readNodeSettings } from '../src/node/settings/node-settings.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();
const MIB = 1024 * 1024;
const BUDGET = { memoryMb: 7_168, cpuPercent: 1_200, scratchMb: 3_072 };
const SLICE = { slice: 'dev-workload.slice' };

/** What a machine publishes of its memory: a workload layer of 19942 MiB beside the reserve. */
const receipt = (workload: Record<string, unknown> = {}) => ({
  schema: 'fleet-host-resources/v1',
  layers: [
    { cgroup: '/system.slice', role: 'reserve' },
    {
      cgroup: '/dev.slice/dev-workload.slice',
      role: 'workload',
      memoryMaxBytes: 19_942 * MIB,
      ...workload,
    },
  ],
});

function systemdWith(units: readonly string[] | null): ReleaseMemorySystemdProbe {
  return {
    inspectUnits: async (asked) =>
      units &&
      new Map(
        asked.map((unit) => [
          unit,
          units.includes(unit)
            ? { loadState: 'loaded', activeState: 'active', subState: 'running' }
            : { loadState: 'not-found', activeState: 'inactive', subState: 'dead' },
        ]),
      ),
    sliceServices: async () => units && [...units],
  };
}

async function node(
  input: {
    settings?: Record<string, unknown>;
    layout?: object | null;
    systemd?: ReleaseMemorySystemdProbe;
    platform?: NodeJS.Platform;
  } = {},
) {
  const targetRoot = await tempRoot('node-settings-');
  const directory = path.join(targetRoot, 'etc/stitchdevkit');
  const layout = path.join(targetRoot, HOST_LAYOUT_RECEIPT);
  if (input.layout !== null) {
    await mkdir(path.dirname(layout), { recursive: true });
    await writeFile(layout, JSON.stringify(input.layout ?? receipt()));
  }
  await writeNodeSettings(directory, input.settings ?? {});
  const file = path.join(directory, NODE_SETTINGS_FILE);
  const run = async (...args: string[]) => {
    const said: string[] = [];
    const exitCode = await runNodeSettingsCli({
      args,
      targetRoot,
      platform: input.platform ?? 'linux',
      systemd: input.systemd ?? systemdWith([]),
      stdout: (text) => said.push(text),
      stderr: (text) => said.push(text),
    });
    return { exitCode, said: said.join('') };
  };
  return {
    directory,
    file,
    run,
    set: (...args: string[]) => run(...args, '--why', 'the test'),
    /** The command refuses, says why, and the file keeps its bytes. */
    async refuses(args: readonly string[], why: string) {
      const before = await readFile(file, 'utf8');
      const answer = await run(...args, '--why', 'the test');
      expect(answer.exitCode, answer.said).toBe(1);
      expect(answer.said).toContain(why);
      expect(await readFile(file, 'utf8')).toBe(before);
    },
  };
}

const budget = (memoryMb = BUDGET.memoryMb) => [
  'run-budget',
  '--value',
  JSON.stringify({ ...BUDGET, memoryMb }),
];

describe('a budget is judged by the memory the machine gives its runs', () => {
  test('one that fits is written, and one that does not leaves the previous in force', async () => {
    const place = await node({ settings: { places: 2, 'run-slice': SLICE } });
    const written = await place.set(...budget());
    expect(written.exitCode, written.said).toBe(0);
    expect((await stat(place.file)).mode & 0o777).toBe(0o644);
    await place.refuses(budget(25_000), '19942 MiB');
    /* The places are the other factor of the same product. */
    await place.refuses(['places', '3'], '21504 MiB');
    expect(
      readNodeSettings(place.directory, (settings) => [
        settings.places,
        settings['run-budget'],
      ]),
    ).toEqual([2, BUDGET]);
  });

  test('the share the slice names is a share of the layer', async () => {
    const place = await node({
      settings: { places: 1, 'run-slice': { ...SLICE, slicePercent: 30 } },
    });
    await place.refuses(budget(), '5982 MiB');
    expect((await place.set(...budget(5_000))).exitCode).toBe(0);
  });

  test('a machine that publishes no layout, a slice outside the workload and one without a limit are refused', async () => {
    const settings = { places: 1, 'run-slice': SLICE };
    await (await node({ settings, layout: null })).refuses(budget(), 'absent');
    await (
      await node({ settings: { places: 1, 'run-slice': { slice: 'system.slice' } } })
    ).refuses(budget(), 'reserve');
    await (
      await node({ settings: { places: 1, 'run-slice': { slice: 'other.slice' } } })
    ).refuses(budget(), 'other.slice');
    await (await node({ settings, layout: receipt({ memoryMaxBytes: null }) })).refuses(
      budget(),
      'dev-workload.slice',
    );
    await (await node({ settings: { places: 1 } })).refuses(budget(), 'slice');
  });

  test('a machine without systemd keeps places and no budget', async () => {
    const place = await node({ platform: 'darwin' });
    expect((await place.set('places', '2')).exitCode).toBe(0);
    await place.refuses(budget(), 'systemd');
  });
});

describe('a list of stands names services the machine has', () => {
  test('a service systemd does not have is refused, and one that went away is only reported', async () => {
    const place = await node({
      settings: { 'pause-stands': { 'gone.service': 'was here' } },
      systemd: systemdWith(['stand-a.service', 'stand-b.service']),
    });
    const added = await place.set('pause-stands', 'stand-a.service', 'holds memory');
    expect(added.exitCode, added.said).toBe(0);
    expect(added.said).toContain('gone.service');
    await place.refuses(['keep-stands', 'stand-c.service', 'why'], 'stand-c.service');
    await place.refuses(['keep-stands', 'stand-a.service', 'why'], 'both lists');
  });

  test('systemd that cannot be read judges nothing', async () => {
    const place = await node({ systemd: systemdWith(null) });
    await place.refuses(['pause-stands', 'stand-a.service', 'why'], 'cannot be read');
  });
});

describe('one command for every setting', () => {
  test('a value outside its bounds, a setting nobody declared and a change without a reason are refused', async () => {
    const place = await node({ settings: { 'free-disk': 10 } });
    await place.refuses(['free-disk', 'abc'], 'free-disk');
    await place.refuses(['priorities', 'sample-app', '101'], 'priorities');
    const before = await readFile(place.file, 'utf8');
    expect((await place.set('no-such-setting', '1')).exitCode).not.toBe(0);
    expect((await place.run('free-disk', '6')).exitCode).not.toBe(0);
    const planned = await place.set('free-disk', '6', '--dry-run');
    expect(planned.exitCode).toBe(0);
    expect(planned.said).toContain('free-disk: 10 → 6');
    /* A plan refuses what the change itself would. */
    expect((await place.set('free-disk', '0', '--dry-run')).exitCode).not.toBe(0);
    expect(await readFile(place.file, 'utf8')).toBe(before);
  });

  test('the account of the web server is one entry, a user or a group', async () => {
    const place = await node({});
    expect((await place.set('web-server', 'user', 'www-data')).exitCode).toBe(0);
    expect(readNodeProfile(place.directory).webServer).toEqual({ user: 'www-data' });
    await place.refuses(['web-server', 'group', 'nginx'], 'one of the two');
    expect((await place.set('web-server', '--value', '{"group":"nginx"}')).exitCode).toBe(
      0,
    );
    expect(readNodeProfile(place.directory).webServer).toEqual({ group: 'nginx' });
  });

  test('it lists what is set and what holds by default, also through devkit', async () => {
    const place = await node({ settings: { priorities: { 'sample-app': 80 } } });
    const shown = await place.run();
    expect(shown.exitCode).toBe(0);
    for (const name of ['priorities', 'sample-app', 'places', 'traffic-switch'])
      expect(shown.said).toContain(name);
    const said: string[] = [];
    expect(
      await runDevkitCli({
        args: ['settings', '--json'],
        location: { targetRoot: path.dirname(path.dirname(place.directory)) },
        stdout: (text) => said.push(text),
        stderr: (text) => said.push(text),
      }),
    ).toBe(0);
    expect(JSON.parse(said.join(''))).toBeDefined();
  });
});
