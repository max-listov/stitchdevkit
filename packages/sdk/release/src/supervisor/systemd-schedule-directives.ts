import type { SystemdSchedule } from '../contract/systemd-schedule.ts';

/**
 * When the timer elapses. A calendar instant missed while the node was down runs once as it
 * comes back when `catchUp` holds. An interval runs as its timer is armed (or one interval after
 * boot) and then one interval after each start: `OnActiveSec=` would count from the timer's
 * activation, which every `daemon-reload` on the node moves to the reload, so on a node whose
 * releases reload more often than the interval the first run never came. `AccuracySec=1s`:
 * systemd's default of a minute would move every run by up to a minute.
 */
export function renderScheduleDirectives(schedule: SystemdSchedule): string[] {
  if ('calendar' in schedule)
    return [
      `OnCalendar=${schedule.calendar}`,
      `Persistent=${schedule.catchUp ? 'true' : 'false'}`,
      'AccuracySec=1s',
    ];
  return [
    `OnBootSec=${schedule.everyMs}ms`,
    `OnUnitActiveSec=${schedule.everyMs}ms`,
    'AccuracySec=1s',
  ];
}
