import { describe, expect, test } from 'bun:test';
import type { StageCaptureInput } from '../src/engine/command.ts';
import { timerObservation, timerSchedule } from '../src/host-apps/scheduled-row.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { systemdObservation } from '../src/host-apps/systemd-observation.ts';

function assertNoUnixTimestamp(input: StageCaptureInput): {
  exitCode: number;
  stdout: string;
  stderr: string;
} | null {
  if (input.args.includes('--timestamp=unix')) {
    return { exitCode: 1, stdout: '', stderr: 'Invalid value: unix.\n' };
  }
  return null;
}

describe('host-apps systemd observation on systemd 249 (--timestamp=utc)', () => {
  test('observe, observeMany and observeTimer succeed when systemctl rejects --timestamp=unix', async () => {
    const seenArgvs: string[][] = [];
    const driver = createDefaultHostAppsDriver({
      async capture(input) {
        seenArgvs.push([input.command, ...input.args]);
        const rejected = assertNoUnixTimestamp(input);
        if (rejected !== null) return rejected;

        if (input.args.includes('demo-sweep.timer')) {
          return {
            exitCode: 0,
            stdout: [
              'Id=demo-sweep.timer',
              'LoadState=loaded',
              'ActiveState=active',
              'NextElapseUSecRealtime=Fri 2026-12-11 06:00:00 UTC',
              'NextElapseUSecMonotonic=',
            ].join('\n'),
            stderr: '',
          };
        }

        if (input.args.includes('demo-idle.timer')) {
          return {
            exitCode: 0,
            stdout: [
              'Id=demo-idle.timer',
              'LoadState=loaded',
              'ActiveState=inactive',
              'NextElapseUSecRealtime=n/a',
              'NextElapseUSecMonotonic=',
            ].join('\n'),
            stderr: '',
          };
        }

        if (
          input.args.includes('demo-api.service') &&
          input.args.includes('demo-web.service')
        ) {
          return {
            exitCode: 0,
            stdout: [
              'Id=demo-api.service',
              'LoadState=loaded',
              'ActiveState=active',
              'SubState=running',
              'Result=success',
              'MainPID=4242',
              'ActiveEnterTimestamp=Fri 2026-12-11 06:00:00 UTC',
              '',
              'Id=demo-web.service',
              'LoadState=loaded',
              'ActiveState=active',
              'SubState=running',
              'Result=success',
              'MainPID=4243',
              'ActiveEnterTimestamp=2026-12-11 06:05:30 UTC',
            ].join('\n'),
            stderr: '',
          };
        }

        return {
          exitCode: 0,
          stdout: [
            'Id=demo-api.service',
            'LoadState=loaded',
            'ActiveState=active',
            'SubState=running',
            'Result=success',
            'MainPID=4242',
            'ActiveEnterTimestamp=Fri 2026-12-11 06:00:00 UTC',
          ].join('\n'),
          stderr: '',
        };
      },
    });

    const single = await driver.observe('demo-api.service');
    expect(single.activeState).toBe('active');
    expect(single.subState).toBe('running');
    expect(single.pid).toBe(4242);
    expect(single.activeEnteredAt).toBe('2026-12-11T06:00:00.000Z');

    const batch = await driver.observeMany?.(['demo-web.service', 'demo-api.service']);
    expect(batch?.get('demo-api.service')?.activeEnteredAt).toBe(
      '2026-12-11T06:00:00.000Z',
    );
    expect(batch?.get('demo-web.service')?.activeEnteredAt).toBe(
      '2026-12-11T06:05:30.000Z',
    );

    const timer = await driver.observeTimer?.('demo-sweep.timer');
    if (!timer) throw new Error('expected timer observation');
    expect(timer.nextElapseRealtimeUsec).toBe(
      Date.parse('2026-12-11T06:00:00.000Z') * 1_000,
    );
    expect(
      timerSchedule({
        service: single,
        timer,
        capturedAt: '2026-12-11T05:00:00.000Z',
        uptimeSeconds: 3600,
      }).nextRunAt,
    ).toBe('2026-12-11T06:00:00.000Z');

    const idleTimer = await driver.observeTimer?.('demo-idle.timer');
    expect(idleTimer?.nextElapseRealtimeUsec).toBeNull();

    expect(seenArgvs).toHaveLength(4);
    for (const argv of seenArgvs) {
      expect(argv).toContain('--timestamp=utc');
      expect(argv).not.toContain('--timestamp=unix');
    }
  });

  test('fails closed on malformed, ambiguous, or non-UTC timestamps in unit and timer observations', () => {
    for (const invalid of [
      '',
      'n/a',
      'N/A',
      '[not set]',
      '0',
      '@0',
      'Thu 1970-01-01 00:00:00 UTC',
      '2026-12-11 06:00:00',
      'Fri 2026-12-11 06:00:00 PST',
      'Fri 2026-12-11 06:00:00 MYT',
      '2026-02-31 06:00:00 UTC',
      '2026-12-11 25:00:00 UTC',
      'not-a-timestamp',
      '12345',
      '@-10',
    ]) {
      const unit = systemdObservation(
        'demo-api.service',
        new Map([
          ['Id', ['demo-api.service']],
          ['ActiveEnterTimestamp', [invalid]],
        ]),
      );
      expect(unit.activeEnteredAt, `unit timestamp: ${invalid}`).toBeNull();

      const timer = timerObservation(
        'demo-sweep.timer',
        new Map([
          ['Id', ['demo-sweep.timer']],
          ['LoadState', ['loaded']],
          ['ActiveState', ['active']],
          ['NextElapseUSecRealtime', [invalid]],
        ]),
      );
      expect(timer.nextElapseRealtimeUsec, `timer timestamp: ${invalid}`).toBeNull();
    }

    /* Positive controls: both --timestamp=utc (with or without weekday/subseconds) and @<seconds> parse identically. */
    expect(
      systemdObservation(
        'demo-api.service',
        new Map([
          ['Id', ['demo-api.service']],
          ['ActiveEnterTimestamp', ['Fri 2026-12-11 06:00:00.250000 UTC']],
        ]),
      ).activeEnteredAt,
    ).toBe('2026-12-11T06:00:00.250Z');
    expect(
      timerObservation(
        'demo-sweep.timer',
        new Map([
          ['Id', ['demo-sweep.timer']],
          ['LoadState', ['loaded']],
          ['ActiveState', ['active']],
          ['NextElapseUSecRealtime', ['2026-12-11 06:00:00 UTC']],
        ]),
      ).nextElapseRealtimeUsec,
    ).toBe(Date.parse('2026-12-11T06:00:00.000Z') * 1_000);
  });

  test('non-zero systemctl exits in observe, observeMany and observeTimer still throw fail-closed errors', async () => {
    const driver = createDefaultHostAppsDriver({
      async capture() {
        return { exitCode: 1, stdout: '', stderr: 'Failed to connect to bus\n' };
      },
    });
    await expect(driver.observe('demo-api.service')).rejects.toThrow(
      'systemd observation failed',
    );
    await expect(driver.observeMany?.(['demo-api.service'])).rejects.toThrow(
      'systemd batch observation failed',
    );
    await expect(driver.observeTimer?.('demo-sweep.timer')).rejects.toThrow(
      'systemd timer observation failed',
    );
  });
});
