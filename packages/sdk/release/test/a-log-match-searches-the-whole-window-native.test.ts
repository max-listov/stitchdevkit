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

    const target = await createDefaultTargetJournalQuery()({
      unit,
      namespace: null,
      reverse: false,
      lines: 3,
      match: 'filler 59',
    });
    expect(
      target.status === 'ok' ? target.entries.map((entry) => entry.message) : target,
    ).toEqual(['filler 5997', 'filler 5998', 'filler 5999']);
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
  },
  120_000,
);
