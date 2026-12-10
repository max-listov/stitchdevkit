import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { runFiniteCommand } from '../../src/command.ts';
import { applyTrafficSwitchNode } from '../src/traffic-switch/node-install.ts';
import {
  handoverRefusalAfter,
  hostTrafficSwitchJournal,
  TrafficSwitchInstallRefusal,
} from '../src/traffic-switch/node-systemctl.ts';
import { trafficSwitchAssets } from './fixtures/traffic-switch-node.ts';
import {
  installedStandInNode,
  refused,
  standInNodeWithChangedUnits,
  systemctlFailing,
} from './fixtures/traffic-switch-stand-in-node.ts';

/*
 * `systemctl reload` says only that the job failed; why the handover was refused is the refusal
 * `devkit-switch handover` wrote to the unit's journal as one `traffic-switch-error/v1` line, and
 * the installer reads its code into its own refusal. A switch busy with a deploy or a pause is
 * asked again until it is free or the wait ends; any other refusal ends the update at once. The new
 * binary is in place only for an attempt: the previous one is back before every wait.
 *
 * The journal is the package's own reader (`hostTrafficSwitchJournal`) over a `journalctl` that
 * answers as the real one does to the arguments the reader passes: JSON entries with cursors,
 * `--after-cursor`, `--lines` and `--reverse`.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const asset = trafficSwitchAssets(roots);

beforeAll(async () => {
  await Promise.all([asset('installed'), asset('next')]);
}, 300_000);

const refusalLine = (code: string, message: string) =>
  JSON.stringify({
    schema: 'traffic-switch-error/v1',
    code,
    message,
    action: 'act on it',
  });

/**
 * A unit journal with cursors, and a `journalctl` that reads it; lines can arrive a few reads late.
 * An entry may have no message, and a message above 4096 bytes is printed as null unless `--all`
 * is asked, as journalctl does.
 */
function unitJournal() {
  const entries: Array<{ cursor: string; message: string | undefined }> = [];
  const late: Array<{ message: string; reads: number }> = [];
  const marks: Array<string[]> = [];
  let reads = 0;
  const write = (message: string | undefined) =>
    entries.push({ cursor: `s=1;i=${entries.length + 1}`, message });
  const encoder = new TextEncoder();
  const command: typeof runFiniteCommand = async (spec) => {
    reads++;
    for (const line of late.splice(0).filter((entry) => {
      if (entry.reads > 0) {
        entry.reads--;
        late.push(entry);
        return false;
      }
      return true;
    }))
      write(line.message);
    const argv = [...spec.argv];
    const option = (name: string) => {
      const at = argv.indexOf(name);
      return at < 0 ? undefined : argv[at + 1];
    };
    let selected = entries;
    const after = option('--after-cursor');
    if (after !== undefined) {
      const at = entries.findIndex((entry) => entry.cursor === after);
      if (at < 0)
        return {
          exitCode: 1,
          signal: null,
          descendantsStopped: false,
          stdout: new Uint8Array(),
          stderr: encoder.encode('Failed to seek to cursor'),
        };
      selected = entries.slice(at + 1);
    } else marks.push(argv);
    selected = selected.slice(-Number(option('--lines') ?? selected.length));
    if (argv.includes('--reverse')) selected = [...selected].reverse();
    return {
      exitCode: 0,
      signal: null,
      descendantsStopped: false,
      stdout: encoder.encode(
        selected
          .map((entry) =>
            JSON.stringify({
              __CURSOR: entry.cursor,
              ...(entry.message === undefined
                ? {}
                : {
                    MESSAGE:
                      entry.message.length > 4096 && !argv.includes('--all')
                        ? null
                        : entry.message,
                  }),
            }),
          )
          .join('\n'),
      ),
      stderr: new Uint8Array(),
    };
  };
  return {
    journal: hostTrafficSwitchJournal(command),
    write,
    writeLate: (message: string, reads: number) => late.push({ message, reads }),
    reads: () => reads,
  };
}

/**
 * A `systemctl` whose reload fails and leaves `lines` in the journal, `lateBy` reads after it
 * returned, recording the binary each reload ran.
 */
function failingReload(
  layout: { binary: string },
  journal: ReturnType<typeof unitJournal>,
  lines: () => string[],
  lateBy = 0,
) {
  const reloads: Buffer[] = [];
  const systemctl = async (args: readonly string[]) => {
    if (args[0] !== 'reload-or-restart') return;
    reloads.push(await readFile(layout.binary));
    for (const line of lines()) journal.writeLate(line, lateBy);
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-systemctl-failed',
      'systemctl reload-or-restart devkit-switch.service exited 1: Job for devkit-switch.service failed',
      'Read the unit journal',
    );
  };
  return { systemctl, reloads };
}

test('a refused handover carries the switch refusal from the journal, and the previous binary is back', async () => {
  const { layout, installed } = await installedNode();
  const next = await readFile((await asset('next')).path);
  const journal = unitJournal();
  /*
   * A busy refusal of an earlier attempt sits before the mark and is not this attempt's reason,
   * though this attempt's own refusal reaches the journal only on a later read.
   */
  journal.write(
    refusalLine('handover-busy', 'an earlier attempt found service shop paused'),
  );
  const reload = failingReload(
    layout,
    journal,
    () => [
      '{"event":"handover-failed","msg":"handover failed; this process keeps serving"}',
      refusalLine(
        'handover-failed',
        'the successor did not take over, and this process keeps serving: the successor exited before it served: exit status 3',
      ),
    ],
    1,
  );
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      systemctl: reload.systemctl,
      journal: journal.journal,
    }),
  );
  expect(failure.code).toBe('traffic-switch-handover-failed');
  expect(failure.message).toContain('handover-failed: the successor did not take over');
  expect(failure.message).toContain('exit status 3');
  expect(failure.message).not.toContain('Job for');
  expect(reload.reloads).toHaveLength(1);
  expect(reload.reloads[0]?.equals(next)).toBeTrue();
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
  expect(await Bun.file(`${layout.binary}.next`).exists()).toBeFalse();
});

test('a switch busy with a pause is asked again with the previous binary in place between asks, then refused as busy', async () => {
  const { layout, installed } = await installedNode();
  const next = await readFile((await asset('next')).path);
  const journal = unitJournal();
  const between: boolean[] = [];
  const reload = failingReload(layout, journal, () => [
    refusalLine(
      'handover-busy',
      'the switch cannot hand over now: service shop is paused',
    ),
  ]);
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      systemctl: reload.systemctl,
      journal: {
        mark: async (service) => {
          between.push((await readFile(layout.binary)).equals(installed));
          return await journal.journal.mark(service);
        },
        after: journal.journal.after,
      },
      busyWaitMs: 2_500,
    }),
  );
  expect(failure.code).toBe('traffic-switch-busy');
  expect(failure.message).toContain('service shop is paused');
  expect(reload.reloads.length).toBeGreaterThanOrEqual(3);
  expect(reload.reloads.every((binary) => binary.equals(next))).toBeTrue();
  /* Before every ask the binary on disk is the one the running switch was started from. */
  expect(between.filter((entry) => entry === false)).toEqual([]);
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
});

test('the reason is the last refusal after the mark, read again while the journal does not hold it yet', async () => {
  const journal = unitJournal();
  journal.write('{"event":"start"}');
  const mark = await journal.journal.mark('devkit-switch.service');
  journal.write('handover-busy: words that look like a code are not a refusal');
  journal.writeLate(refusalLine('handover-busy', 'first'), 1);
  journal.writeLate('{"event":"x"}', 1);
  journal.writeLate(refusalLine('handover-failed', 'second'), 1);
  const before = journal.reads();
  expect(
    await handoverRefusalAfter(journal.journal, 'devkit-switch.service', mark),
  ).toEqual({
    schema: 'traffic-switch-error/v1',
    code: 'handover-failed',
    message: 'second',
    action: 'act on it',
  });
  expect(journal.reads() - before).toBeGreaterThanOrEqual(2);
  expect(
    await handoverRefusalAfter(
      journal.journal,
      'x.service',
      await journal.journal.mark('x.service'),
      300,
    ),
  ).toBeNull();
  /* An empty journal at the mark reads every line after it; an unreadable one gives no reason. */
  const empty = unitJournal();
  const first = await empty.journal.mark('devkit-switch.service');
  expect(first).toEqual({ after: undefined });
  empty.write(refusalLine('handover-busy', 'only'));
  expect(
    (await handoverRefusalAfter(empty.journal, 'devkit-switch.service', first))?.code,
  ).toBe('handover-busy');
  expect(
    await handoverRefusalAfter(empty.journal, 'devkit-switch.service', null, 0),
  ).toBeNull();
});

test('a mark after an entry with no line is past it, and a refusal longer than 4096 bytes is read whole', async () => {
  const service = 'devkit-switch.service';
  const journal = unitJournal();
  journal.write(refusalLine('handover-busy', 'an earlier attempt, before the mark'));
  journal.write(undefined);
  const mark = await journal.journal.mark(service);
  expect(mark?.after).toBeDefined();
  expect(await handoverRefusalAfter(journal.journal, service, mark, 0)).toBeNull();
  const long = 'the successor printed more than a page: '.padEnd(5_000, 'x');
  journal.write(refusalLine('handover-failed', long));
  expect((await handoverRefusalAfter(journal.journal, service, mark, 0))?.message).toBe(
    long,
  );
});

const installedNode = async () =>
  await installedStandInNode(roots, await asset('installed'));

async function nodeWithChangedUnits() {
  const node = await standInNodeWithChangedUnits(roots, await asset('installed'));
  afterAll(node.stop);
  return node;
}

test('a daemon-reload or enable that fails before the restart puts the previous binary and units back, and leaves the running switch alone', async () => {
  for (const failing of [
    'daemon-reload',
    'enable devkit-switch.socket devkit-switch-control.socket devkit-switch.service',
  ]) {
    const { layout, installed, socketUnit } = await nodeWithChangedUnits();
    const systemctl = systemctlFailing({ [failing]: 1 });
    const failure = await refused(
      applyTrafficSwitchNode({
        layout,
        asset: await asset('next'),
        systemctl: systemctl.systemctl,
        answerTimeoutMs: 1_000,
      }),
    );
    expect(failure.code).toBe('traffic-switch-unchanged');
    expect(failure.message).toContain(`systemctl ${failing} exited 1`);
    expect(failure.message).toContain('keeps serving as running-now');
    expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
    expect((await readFile(layout.socketUnitFile)).equals(socketUnit)).toBeTrue();
    /* The files are put back and read again; nothing is restarted. */
    expect(systemctl.calls.filter((call) => call.startsWith('restart'))).toEqual([]);
    expect(systemctl.calls.at(-1)).toBe('daemon-reload');
  }
});

test('putting the files back before a restart that fails too leaves the running switch serving, and says so', async () => {
  const { layout } = await nodeWithChangedUnits();
  const systemctl = systemctlFailing({ 'daemon-reload': 2 });
  const failing = systemctlFailing({
    'enable devkit-switch.socket devkit-switch-control.socket devkit-switch.service': 1,
  });
  const calls: string[] = [];
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      /* enable fails first; then the rollback's daemon-reload, the second one, fails. */
      systemctl: async (args) => {
        calls.push(args.join(' '));
        await failing.systemctl(args);
        await systemctl.systemctl(args);
      },
      answerTimeoutMs: 1_000,
    }),
  );
  expect(failure.code).toBe('traffic-switch-rollback-incomplete');
  expect(failure.message).toContain('keeps serving as running-now');
  expect(failure.message).toContain('systemctl daemon-reload exited 1');
  expect(failure.action).not.toContain('may serve no traffic');
  expect(calls.filter((call) => call.startsWith('restart'))).toEqual([]);
});

test('a rollback that fails too is refused as rollback-failed, naming both falls', async () => {
  const { layout } = await nodeWithChangedUnits();
  const systemctl = systemctlFailing({ 'restart devkit-switch.service': 1 });
  const again = systemctlFailing({ 'restart devkit-switch.service': 2 });
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      /* The restart of the update fails, and so does the rollback's restart. */
      systemctl: async (args) => {
        await again.systemctl(args);
        await systemctl.systemctl(args);
      },
      answerTimeoutMs: 1_000,
    }),
  );
  expect(failure.code).toBe('traffic-switch-rollback-failed');
  expect(failure.message).toContain('systemctl restart devkit-switch.service exited 1');
  expect(failure.message).toContain('putting the previous one back failed too');
  expect(failure.action).toContain('The node may serve no traffic');
});

test('a restarted switch that never answers as the new version is a restart that failed, not an unstable one', async () => {
  const { layout, installed } = await nodeWithChangedUnits();
  const systemctl = systemctlFailing({});
  const failure = await refused(
    applyTrafficSwitchNode({
      layout,
      asset: await asset('next'),
      systemctl: systemctl.systemctl,
      answerTimeoutMs: 1_000,
    }),
  );
  /* The class is what the update reached, an answer or not, never a word of the reason. */
  expect(failure.code).toBe('traffic-switch-restart-failed');
  expect(failure.message).toContain('traffic-switch-not-answering');
  expect((await readFile(layout.binary)).equals(installed)).toBeTrue();
});
