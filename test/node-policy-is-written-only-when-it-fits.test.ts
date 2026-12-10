import { describe, expect, test } from 'bun:test';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parseNodePolicyArguments,
  runNodePolicyCli,
} from '../packages/sdk/release/src/node/policy/cli.ts';
import {
  runNodePolicy,
  showNodePolicy,
} from '../packages/sdk/release/src/node/policy/policy.ts';
import type { ReleaseMemorySystemdProbe } from '../packages/sdk/release/src/node/policy/release-memory-contract.ts';
import { setRunEnvelopePolicy } from '../packages/sdk/release/src/node/policy/set-envelope.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const MIB = 1024 * 1024;

/** The receipt a machine publishes: a workload layer of 19942 MiB beside the reserve. */
function receipt(workload: Record<string, unknown> = {}) {
  return {
    schema: 'fleet-host-resources/v1',
    machineBytes: 24_601_116_672,
    layers: [
      {
        cgroup: '/system.slice',
        role: 'reserve',
        percent: 10,
        memoryLowBytes: 2_459_959_296,
      },
      {
        cgroup: '/user.slice',
        role: 'interactive',
        percent: 5,
        memoryMaxBytes: 1_229_979_648,
      },
      {
        cgroup: '/dev.slice/dev-workload.slice',
        role: 'workload',
        percent: 85,
        memoryMaxBytes: 19_942 * MIB,
        ...workload,
      },
    ],
    units: [],
  };
}

function envelope(
  policy: {
    memoryMb?: number;
    concurrentRuns?: number;
    slice?: string;
    slicePercent?: number;
  } = {},
) {
  return {
    schema: 'node-run-envelope/v2',
    policy: {
      budget: {
        memoryMb: policy.memoryMb ?? 7168,
        cpuPercent: 1200,
        scratchMb: 3072,
      },
      concurrentRuns: policy.concurrentRuns ?? 1,
      placement: {
        manager: 'system',
        slice: policy.slice ?? 'dev-workload.slice',
        ...(policy.slicePercent === undefined
          ? {}
          : { slicePercent: policy.slicePercent }),
      },
    },
  };
}

const releaseMemory = {
  schema: 'release-memory/v1',
  pauseSystemd: [{ unit: 'stand-a.service', reason: 'a dev stand a release may stop' }],
  keepSystemd: [{ unit: 'stand-b.service', reason: 'the owner keeps it running' }],
  systemdSlice: 'dev-stands.slice',
};

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

async function node(input: {
  envelope?: unknown;
  releaseMemory?: unknown;
  receipt?: unknown;
  installed?: string;
}) {
  const root = await tempRoot('node-policy-');
  const from = path.join(root, 'source');
  const to = path.join(root, 'etc');
  const historyDir = path.join(root, 'history');
  await Bun.write(path.join(from, '.keep'), '');
  await Bun.write(path.join(to, '.keep'), '');
  if (input.envelope !== undefined)
    await writeFile(path.join(from, 'run-envelope.json'), json(input.envelope));
  if (input.releaseMemory !== undefined)
    await writeFile(path.join(from, 'release-memory.json'), json(input.releaseMemory));
  if (input.installed !== undefined)
    await writeFile(path.join(to, 'run-envelope.json'), input.installed);
  const layout = path.join(root, 'host-resources.json');
  if (input.receipt !== undefined) await writeFile(layout, json(input.receipt));
  return { root, from, to, layout, historyDir };
}

function holdsSystemd(units: string[] | null): ReleaseMemorySystemdProbe {
  return {
    inspectUnits: async (requested) => {
      if (units === null) return null;
      const set = new Set(units);
      return new Map(
        requested.map((unit) => [
          unit,
          {
            loadState: set.has(unit) ? 'loaded' : 'not-found',
            activeState: set.has(unit) ? 'active' : 'inactive',
            subState: set.has(unit) ? 'running' : 'dead',
          },
        ]),
      );
    },
    sliceServices: async () => (units === null ? null : [...units]),
  };
}

describe('installed node-policy command', () => {
  test('a sound directory is written whole, mode 644, archives replaced files locally, and a second write changes nothing', async () => {
    const place = await node({ envelope: envelope(), releaseMemory, receipt: receipt() });
    const systemd = holdsSystemd(['stand-a.service', 'stand-b.service']);
    const clock = () => new Date('2026-11-28T07:15:00.000Z');
    const written = await runNodePolicy(
      {
        mode: 'write',
        source: { kind: 'directory', directory: place.from },
        to: place.to,
        layout: place.layout,
        historyDir: place.historyDir,
      },
      { systemd, now: clock },
    );
    expect(written.exitCode).toBe(0);
    expect(written.lines).toContain(
      `run-envelope.json: fits: 1 run(s) × 7168 MiB = 7168 MiB against 19942 MiB, 100% of the 19942 MiB ${place.layout} gives dev-workload.slice`,
    );
    expect(written.lines).toContain(
      'release-memory.json: names every systemd stand: 1 paused by a release, 1 kept running in dev-stands.slice',
    );
    for (const name of ['run-envelope.json', 'release-memory.json']) {
      const target = path.join(place.to, name);
      expect(await readFile(target, 'utf8')).toBe(
        await readFile(path.join(place.from, name), 'utf8'),
      );
      expect((await stat(target)).mode & 0o777).toBe(0o644);
    }
    const again = await runNodePolicy(
      {
        mode: 'write',
        source: { kind: 'directory', directory: place.from },
        to: place.to,
        layout: place.layout,
        historyDir: place.historyDir,
      },
      { systemd, now: clock },
    );
    expect(again.lines.filter((line) => line.endsWith(': unchanged'))).toHaveLength(2);

    /* Updating an active file archives the prior bytes in the machine's local history directory. */
    const previousBytes = await readFile(
      path.join(place.to, 'run-envelope.json'),
      'utf8',
    );
    const candidateFile = path.join(place.root, 'candidate-envelope.json');
    await writeFile(candidateFile, json(envelope({ memoryMb: 9216 })));
    const replaced = await runNodePolicy(
      {
        mode: 'write',
        source: { kind: 'file', file: candidateFile },
        to: place.to,
        layout: place.layout,
        historyDir: place.historyDir,
      },
      { systemd, now: clock },
    );
    expect(replaced.exitCode).toBe(0);
    expect(
      replaced.lines.some((line) => line.includes('previous revision saved to')),
    ).toBe(true);
    const archived = await readdir(place.historyDir);
    expect(archived).toEqual(['20261128T071500Z-run-envelope.json']);
    expect(await readFile(path.join(place.historyDir, archived[0] ?? ''), 'utf8')).toBe(
      previousBytes,
    );
    expect(
      JSON.parse(await readFile(path.join(place.to, 'run-envelope.json'), 'utf8')).policy
        .budget.memoryMb,
    ).toBe(9216);
  });

  test('check judges in place or from a candidate without writing anything', async () => {
    const place = await node({
      envelope: envelope(),
      receipt: receipt(),
      installed: '{}\n',
    });
    const checked = await runNodePolicy({
      mode: 'check',
      source: { kind: 'directory', directory: place.from },
      to: place.to,
      layout: place.layout,
      historyDir: null,
    });
    expect(checked.exitCode).toBe(0);
    expect(checked.lines.at(-1)).toBe(
      `${path.join(place.to, 'run-envelope.json')}: differs; write would install ${path.join(place.from, 'run-envelope.json')}`,
    );
    expect(await readFile(path.join(place.to, 'run-envelope.json'), 'utf8')).toBe('{}\n');

    /* In-place check judges the active config directory directly. */
    await writeFile(
      path.join(place.to, 'run-envelope.json'),
      json(envelope({ memoryMb: 9216 })),
    );
    const inPlace = await runNodePolicy({
      mode: 'check',
      source: { kind: 'in-place' },
      to: place.to,
      layout: place.layout,
      historyDir: null,
    });
    expect(inPlace.exitCode).toBe(0);
    expect(inPlace.lines.at(-1)).toBe(
      `${path.join(place.to, 'run-envelope.json')}: active`,
    );
  });

  test('show reports active and absent files without mutating the machine', async () => {
    const place = await node({
      receipt: receipt(),
      installed: json(envelope({ memoryMb: 9216 })),
    });
    const shown = await showNodePolicy({
      configDir: place.to,
      layout: place.layout,
      historyDir: place.historyDir,
    });
    expect(shown.exitCode).toBe(0);
    expect(shown.result.schema).toBe('node-policy-show/v1');
    expect(
      shown.result.files.find((entry) => entry.name === 'run-envelope.json')?.verdict,
    ).toBe('sound');
    expect(
      shown.result.files.find((entry) => entry.name === 'release-memory.json')?.verdict,
    ).toBe('absent');
  });

  test('set updates the machine envelope after judging fit, and refuses oversized values without writing', async () => {
    const place = await node({
      receipt: receipt(),
      installed: json(envelope({ memoryMb: 7168 })),
    });
    const before = await readFile(path.join(place.to, 'run-envelope.json'), 'utf8');

    /* Negative control: oversized budget refuses before touching the active file. */
    const oversized = await setRunEnvelopePolicy({
      to: place.to,
      layout: place.layout,
      historyDir: place.historyDir,
      check: false,
      patch: { memoryMb: 25_000 },
    });
    expect(oversized.exitCode).toBe(1);
    expect(oversized.lines[0]).toStartWith(
      'run-envelope.json: run-envelope-exceeds-layout:',
    );
    expect(await readFile(path.join(place.to, 'run-envelope.json'), 'utf8')).toBe(before);

    /* Dry-run --check validates and writes nothing. */
    const dryRun = await setRunEnvelopePolicy({
      to: place.to,
      layout: place.layout,
      historyDir: place.historyDir,
      check: true,
      patch: { memoryMb: 9216 },
    });
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.lines.at(-1)).toContain('set without --check would update');
    expect(await readFile(path.join(place.to, 'run-envelope.json'), 'utf8')).toBe(before);

    /* Real set writes atomically and saves the previous revision locally. */
    const applied = await setRunEnvelopePolicy(
      {
        to: place.to,
        layout: place.layout,
        historyDir: place.historyDir,
        check: false,
        patch: { memoryMb: 9216 },
      },
      { now: () => new Date('2026-11-28T07:20:00.000Z') },
    );
    expect(applied.exitCode).toBe(0);
    expect(
      JSON.parse(await readFile(path.join(place.to, 'run-envelope.json'), 'utf8')).policy
        .budget.memoryMb,
    ).toBe(9216);
    expect(await readdir(place.historyDir)).toEqual([
      '20261128T072000Z-run-envelope.json',
    ]);
  });

  test('runs that do not fit the workload layer are refused and nothing is written', async () => {
    const place = await node({
      envelope: envelope({ concurrentRuns: 3 }),
      releaseMemory,
      receipt: receipt(),
    });
    const refused = await runNodePolicy(
      {
        mode: 'write',
        source: { kind: 'directory', directory: place.from },
        to: place.to,
        layout: place.layout,
        historyDir: place.historyDir,
      },
      { systemd: holdsSystemd(['stand-a.service', 'stand-b.service']) },
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.lines[0]).toStartWith(
      'run-envelope.json: run-envelope-exceeds-layout: 3 run(s) × 7168 MiB = 21504 MiB against 19942 MiB',
    );
    expect(refused.lines.at(-1)).toBe(
      `node-policy-refused: nothing was written to ${place.to}`,
    );
    /* The sound release-memory.json is not installed beside a refused envelope. */
    expect(await Bun.file(path.join(place.to, 'release-memory.json')).exists()).toBe(
      false,
    );
  });

  test('the share the envelope names is a share of the layer', async () => {
    const place = await node({
      envelope: envelope({ slicePercent: 30 }),
      receipt: receipt(),
    });
    const refused = await runNodePolicy({
      mode: 'check',
      source: { kind: 'directory', directory: place.from },
      to: place.to,
      layout: place.layout,
      historyDir: null,
    });
    expect(refused.lines[0]).toBe(
      `run-envelope.json: run-envelope-exceeds-layout: 1 run(s) × 7168 MiB = 7168 MiB against 5982 MiB, 30% of the 19942 MiB ${place.layout} gives dev-workload.slice`,
    );
  });

  test('a machine with no layout receipt is its own refusal, not a fit', async () => {
    const place = await node({ envelope: envelope() });
    const refused = await runNodePolicy({
      mode: 'write',
      source: { kind: 'directory', directory: place.from },
      to: place.to,
      layout: place.layout,
      historyDir: null,
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.lines[0]).toBe(
      `run-envelope.json: node-layout-undeclared: ${place.layout} is absent: the machine declares no memory layout, so whether the runs fit in it cannot be judged`,
    );
  });

  test('a slice outside the workload layer, unknown to the layout or unbounded is refused by name', async () => {
    const reserve = await node({
      envelope: envelope({ slice: 'system.slice' }),
      receipt: receipt(),
    });
    expect(
      (
        await runNodePolicy({
          mode: 'check',
          source: { kind: 'directory', directory: reserve.from },
          to: reserve.to,
          layout: reserve.layout,
          historyDir: null,
        })
      ).lines[0],
    ).toStartWith(
      'run-envelope.json: run-envelope-slice-not-workload: system.slice is the reserve layer',
    );
    const unknown = await node({
      envelope: envelope({ slice: 'other.slice' }),
      receipt: receipt(),
    });
    expect(
      (
        await runNodePolicy({
          mode: 'check',
          source: { kind: 'directory', directory: unknown.from },
          to: unknown.to,
          layout: unknown.layout,
          historyDir: null,
        })
      ).lines[0],
    ).toStartWith(
      'run-envelope.json: run-envelope-slice-undeclared: other.slice is no layer',
    );
    const unbounded = await node({
      envelope: envelope(),
      receipt: receipt({ memoryMaxBytes: null }),
    });
    expect(
      (
        await runNodePolicy({
          mode: 'check',
          source: { kind: 'directory', directory: unbounded.from },
          to: unbounded.to,
          layout: unbounded.layout,
          historyDir: null,
        })
      ).lines[0],
    ).toStartWith('run-envelope.json: node-layout-slice-unbounded:');
    const unplaced = await node({
      envelope: {
        schema: 'node-run-envelope/v2',
        policy: { ...envelope().policy, placement: undefined },
      },
      receipt: receipt(),
    });
    expect(
      (
        await runNodePolicy({
          mode: 'check',
          source: { kind: 'directory', directory: unplaced.from },
          to: unplaced.to,
          layout: unplaced.layout,
          historyDir: null,
        })
      ).lines[0],
    ).toStartWith('run-envelope.json: run-envelope-unplaced:');
  });

  test('a list of stands that parted from systemd, systemd that cannot be read, or legacy pausePm2 is refused', async () => {
    const place = await node({ releaseMemory });
    const drift = await runNodePolicy(
      {
        mode: 'write',
        source: { kind: 'directory', directory: place.from },
        to: place.to,
        layout: place.layout,
        historyDir: null,
      },
      { systemd: holdsSystemd(['stand-a.service', 'stand-c.service']) },
    );
    expect(drift.exitCode).toBe(1);
    expect(drift.lines[0]).toBe(
      'release-memory.json: release-memory-drift: release-memory.json names stand-b.service, which systemd does not have loaded; systemd slice dev-stands.slice holds stand-c.service, which release-memory.json does not name and no release pauses',
    );
    const unread = await runNodePolicy(
      {
        mode: 'write',
        source: { kind: 'directory', directory: place.from },
        to: place.to,
        layout: place.layout,
        historyDir: null,
      },
      { systemd: holdsSystemd(null) },
    );
    expect(unread.lines[0]).toStartWith('release-memory.json: release-memory-unjudged:');

    const legacyPm2 = await node({
      releaseMemory: {
        schema: 'release-memory/v1',
        pausePm2: [{ name: 'legacy-stand', reason: 'removed' }],
      },
    });
    const refusedLegacy = await runNodePolicy(
      {
        mode: 'check',
        source: { kind: 'directory', directory: legacyPm2.from },
        to: legacyPm2.to,
        layout: legacyPm2.layout,
        historyDir: null,
      },
      { systemd: holdsSystemd([]) },
    );
    expect(refusedLegacy.exitCode).toBe(1);
    expect(refusedLegacy.lines[0]).toStartWith(
      'release-memory.json: release-memory-unreadable:',
    );
  });

  test('a document that is not its schema, an unknown file, or an empty directory is refused', async () => {
    const wrong = await node({
      envelope: { schema: 'node-run-envelope/v1' },
      receipt: receipt(),
    });
    expect(
      (
        await runNodePolicy({
          mode: 'check',
          source: { kind: 'directory', directory: wrong.from },
          to: wrong.to,
          layout: wrong.layout,
          historyDir: null,
        })
      ).lines[0],
    ).toStartWith(
      'run-envelope.json: run-envelope-unreadable: not a node-run-envelope/v2 document:',
    );
    const broken = await node({ receipt: receipt() });
    await writeFile(path.join(broken.from, 'release-memory.json'), '{"schema":');
    expect(
      (
        await runNodePolicy({
          mode: 'check',
          source: { kind: 'directory', directory: broken.from },
          to: broken.to,
          layout: broken.layout,
          historyDir: null,
        })
      ).lines[0],
    ).toStartWith('release-memory.json: release-memory-unreadable: not JSON:');
    const empty = await node({});
    const none = await runNodePolicy({
      mode: 'check',
      source: { kind: 'directory', directory: empty.from },
      to: empty.to,
      layout: empty.layout,
      historyDir: null,
    });
    expect(none.exitCode).toBe(1);
    expect(none.lines[0]).toStartWith('node-policy-source-empty:');

    /* On a clean standalone host with no policy directory or fleet layout receipt, in-place check succeeds as unmanaged. */
    const cleanHost = await runNodePolicy({
      mode: 'check',
      source: { kind: 'in-place' },
      to: path.join(empty.root, 'absent-etc-stitchdevkit'),
      layout: path.join(empty.root, 'absent-var-lib-fleet', 'host-resources.json'),
      historyDir: null,
    });
    expect(cleanHost.exitCode).toBe(0);
    expect(cleanHost.lines[0]).toStartWith('unmanaged: no node policy files configured');

    const unknownFile = path.join(empty.root, 'random.json');
    await writeFile(unknownFile, JSON.stringify({ schema: 'something-else/v1' }));
    const unknownOutcome = await runNodePolicy({
      mode: 'write',
      source: { kind: 'file', file: unknownFile },
      to: empty.to,
      layout: empty.layout,
      historyDir: null,
    });
    expect(unknownOutcome.exitCode).toBe(1);
    expect(unknownOutcome.lines[0]).toStartWith('node-policy-unknown-file:');
  });

  test('the projects that go first in the line are written with the rest, and a project named twice writes nothing', async () => {
    const place = await node({ envelope: envelope(), receipt: receipt() });
    await writeFile(
      path.join(place.from, 'run-priorities.json'),
      json({
        schema: 'node-run-priorities/v1',
        projects: [
          { project: 'sample-app', priority: 10, reason: 'its release goes first today' },
        ],
      }),
    );
    const written = await runNodePolicy({
      mode: 'write',
      source: { kind: 'directory', directory: place.from },
      to: place.to,
      layout: place.layout,
      historyDir: null,
    });
    expect(written.exitCode).toBe(0);
    expect(written.lines).toContain(
      'run-priorities.json: orders the line: sample-app 10',
    );
    expect(await readFile(path.join(place.to, 'run-priorities.json'), 'utf8')).toBe(
      await readFile(path.join(place.from, 'run-priorities.json'), 'utf8'),
    );

    const twice = await node({ envelope: envelope(), receipt: receipt() });
    await writeFile(
      path.join(twice.from, 'run-priorities.json'),
      json({
        schema: 'node-run-priorities/v1',
        projects: [
          { project: 'sample-app', priority: 10, reason: 'a' },
          { project: 'sample-app', priority: 5, reason: 'b' },
        ],
      }),
    );
    const refused = await runNodePolicy({
      mode: 'write',
      source: { kind: 'directory', directory: twice.from },
      to: twice.to,
      layout: twice.layout,
      historyDir: null,
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.lines).toContain(
      `node-policy-refused: nothing was written to ${twice.to}`,
    );
    expect(await Bun.file(path.join(twice.to, 'run-envelope.json')).exists()).toBe(false);
  });

  test('CLI parses show, check, write and set, and runs end-to-end against a staged node root', async () => {
    const defaults = {
      to: '/etc/node',
      layout: '/var/layout.json',
      historyDir: '/var/state/node-policy-history',
    };
    expect(parseNodePolicyArguments(['check'], defaults)).toEqual({
      kind: 'policy',
      request: {
        mode: 'check',
        source: { kind: 'in-place' },
        to: '/etc/node',
        layout: '/var/layout.json',
        historyDir: '/var/state/node-policy-history',
      },
    });
    expect(
      parseNodePolicyArguments(['write', '--file', '/tmp/e.json'], defaults),
    ).toEqual({
      kind: 'policy',
      request: {
        mode: 'write',
        source: { kind: 'file', file: '/tmp/e.json' },
        to: '/etc/node',
        layout: '/var/layout.json',
        historyDir: '/var/state/node-policy-history',
      },
    });
    expect(
      parseNodePolicyArguments(['set', '--memory-mb', '9216', '--check'], defaults),
    ).toEqual({
      kind: 'set',
      request: {
        to: '/etc/node',
        layout: '/var/layout.json',
        historyDir: '/var/state/node-policy-history',
        check: true,
        patch: { memoryMb: 9216 },
      },
    });
    for (const argv of [
      [],
      ['apply', '--from', '/src'],
      ['write'],
      ['check', '--from', '/a', '--file', '/b'],
      ['set'],
      ['set', '--memory-mb', '0'],
      ['check', '--force', 'x'],
    ]) {
      expect(() => parseNodePolicyArguments(argv, defaults)).toThrow();
    }

    /* End-to-end CLI against a staged node root without any DevKit repository. */
    const place = await node({
      receipt: receipt(),
      installed: json(envelope({ memoryMb: 7168 })),
    });
    const out: string[] = [];
    const code = await runNodePolicyCli({
      args: [
        'set',
        '--memory-mb',
        '9216',
        '--to',
        place.to,
        '--layout',
        place.layout,
        '--history-dir',
        place.historyDir,
      ],
      write: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out.some((line) => line.includes('9216 MiB'))).toBe(true);
    const jsonOut: string[] = [];
    const showCode = await runNodePolicyCli({
      args: ['show', '--to', place.to, '--layout', place.layout, '--json'],
      write: (line) => jsonOut.push(line),
    });
    expect(showCode).toBe(0);
    const parsedShow = JSON.parse(jsonOut.join('\n'));
    expect(parsedShow.schema).toBe('node-policy-show/v1');
    expect(
      parsedShow.files.find(
        (entry: { name: string }) => entry.name === 'run-envelope.json',
      ).document.policy.budget.memoryMb,
    ).toBe(9216);
  });
});
