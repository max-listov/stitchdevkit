import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { logsDevStand } from '../src/dev-stand/observe.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { createDefaultTargetJournalQuery } from '../src/node/logs/target-log-journal.ts';

const journalTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemd-run'),
    needs.command('journalctl'),
  ),
);

const FILLER = 6_000;

/**
 * A unit whose first line is `needle`, followed by more entries than the 5,000 a reader once
 * looked at: the needle is in the window and older than the last 5,000 of it.
 */
async function unitWithAnOldNeedle(unit: string, needle: string): Promise<void> {
  const started = await runProcess(
    [
      'systemd-run',
      `--unit=${unit}`,
      '--wait',
      '--quiet',
      '--collect',
      /* In the environment, not the arguments: systemd's own `Started …` line quotes the arguments. */
      `--setenv=NEEDLE=${needle}`,
      '--',
      '/bin/sh',
      '-c',
      `printf '%s\\n' "$NEEDLE"; seq 1 ${FILLER} | sed 's/^/filler /'`,
    ],
    '/',
  );
  expect(started.exitCode, started.stderr).toBe(0);
  await until(
    async () => {
      const counted = await runProcess(
        [
          'journalctl',
          '--unit',
          unit,
          '--no-pager',
          '--quiet',
          '--output=cat',
          '--grep',
          `^filler ${FILLER}$`,
        ],
        '/',
      );
      return counted.stdout.trim() === `filler ${FILLER}`;
    },
    30_000,
    'journald holds the last filler line',
  );
}

journalTest(
  'a log match finds an entry older than the last 5,000 of its window, as a literal, in time order',
  async () => {
    const id = `logmatch${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const unit = `${id}-api-dev.service`;
    /* Regex syntax in it: matched as a pattern it would be refused, or find other lines. */
    const needle = `needle ${id} a.(b)*[c]`;
    await unitWithAnOldNeedle(unit, needle);

    const declaration = defineDevStand({
      id,
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'test' },
        },
      ],
    });
    const devLogs = await logsDevStand({
      declaration,
      driver: createDefaultDevStandHostDriver(),
      match: needle,
      lines: 5,
    });
    expect(devLogs.lines).toEqual([needle]);
    const lastThree = await logsDevStand({
      declaration,
      driver: createDefaultDevStandHostDriver(),
      match: 'filler 59',
      lines: 3,
    });
    expect(lastThree.lines).toEqual(['filler 5997', 'filler 5998', 'filler 5999']);

    const hostApps = await createDefaultHostAppsDriver().journal(
      unit,
      5,
      undefined,
      undefined,
      {
        match: needle,
      },
    );
    expect(hostApps.status === 'ok' ? hostApps.lines : hostApps).toEqual([needle]);

    const targetMessages = async (query: {
      reverse: boolean;
      match?: string;
      since?: string;
      cursor?: string;
    }) => {
      const page = await createDefaultTargetJournalQuery()({
        unit,
        namespace: null,
        lines: 3,
        ...query,
      });
      if (page.status !== 'ok') throw new Error(page.detail);
      return page.entries;
    };
    const texts = async (query: Parameters<typeof targetMessages>[0]) =>
      (await targetMessages(query)).map((entry) => entry.message);
    expect(await texts({ reverse: true, match: 'filler 59' })).toEqual([
      'filler 5999',
      'filler 5998',
      'filler 5997',
    ]);
    /* The window holds more entries than the page: a read from its beginning is the first of them. */
    expect(await texts({ reverse: false, match: 'filler 59' })).toEqual([
      'filler 59',
      'filler 590',
      'filler 591',
    ]);
    const [first] = await targetMessages({ reverse: false, match: 'filler 1' });
    const since = new Date(
      Number(BigInt(first?.realtimeTimestampUsec ?? '0') / 1_000n) - 60_000,
    ).toISOString();
    const opening = await targetMessages({ reverse: false, since });
    const page = opening.map((entry) => entry.message);
    expect(await texts({ reverse: false })).toEqual(page);
    expect(page.some((text) => text.startsWith('filler 59'))).toBe(false);
    const next = await targetMessages({
      reverse: false,
      cursor: opening.at(-1)?.cursor ?? '',
    });
    const five = await createDefaultTargetJournalQuery()({
      unit,
      namespace: null,
      reverse: false,
      lines: 5,
      since,
    });
    expect([...opening, ...next.slice(1)]).toEqual(
      five.status === 'ok' ? five.entries : [],
    );
    const found = await createDefaultTargetJournalQuery()({
      unit,
      namespace: null,
      reverse: false,
      lines: 5,
      match: needle,
    });
    expect(
      found.status === 'ok' ? found.entries.map((entry) => entry.message) : found,
    ).toEqual([needle]);

    /* journalctl ends with 1 here, as it does when it cannot read the journal. */
    const absent = `absent-${id}`;
    const nothing = await logsDevStand({
      declaration,
      driver: createDefaultDevStandHostDriver(),
      match: absent,
      json: true,
    });
    expect(nothing).toMatchObject({ exitCode: 0, lines: [], entries: [] });
    expect(
      await createDefaultHostAppsDriver().journal(unit, 5, undefined, undefined, {
        match: absent,
      }),
    ).toMatchObject({ status: 'ok', lines: [], cursor: expect.any(String) });
    expect(
      await createDefaultTargetJournalQuery()({
        unit,
        namespace: null,
        reverse: false,
        lines: 5,
        match: absent,
      }),
    ).toEqual({ status: 'ok', entries: [] });
  },
  120_000,
);
