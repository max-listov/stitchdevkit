import type { LaunchdCalendarInterval } from 'stitchkit/service-host';
import type { SystemdSchedule } from '../contract/systemd-schedule.ts';

const MAX_CALENDAR_INTERVAL_ENTRIES = 128;

const WEEKDAY_BY_NAME: Readonly<Record<string, number>> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const CALENDAR_SHORTHANDS: Readonly<Record<string, LaunchdCalendarInterval>> = {
  minutely: {},
  hourly: { minute: 0 },
  daily: { hour: 0, minute: 0 },
  weekly: { weekday: 1, hour: 0, minute: 0 },
  monthly: { day: 1, hour: 0, minute: 0 },
  yearly: { month: 1, day: 1, hour: 0, minute: 0 },
  annually: { month: 1, day: 1, hour: 0, minute: 0 },
};

/** Typed failure thrown when a `SystemdSchedule` cannot be represented faithfully in `launchd`. */
export class LaunchdScheduleRefusal extends Error {
  readonly code = 'launchd-schedule-unsupported';

  constructor(message: string) {
    super(`launchd-schedule-unsupported: ${message}`);
    this.name = 'LaunchdScheduleRefusal';
  }
}

function parseNumericCalendarField(
  raw: string,
  min: number,
  max: number,
  fieldName: string,
): readonly number[] | null {
  if (raw === '*') return null;
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const stepMatch = /^\*\/([1-9]\d*)$/u.exec(part);
    if (stepMatch?.[1] !== undefined) {
      const step = Number(stepMatch[1]);
      if (!Number.isSafeInteger(step) || step <= 0 || step > max - min + 1) {
        throw new LaunchdScheduleRefusal(
          `unsupported ${fieldName} step "${part}" for launchd StartCalendarInterval`,
        );
      }
      for (let value = min; value <= max; value += step) values.add(value);
      continue;
    }
    if (!/^\d{1,2}$/u.test(part)) {
      throw new LaunchdScheduleRefusal(
        `unsupported ${fieldName} token "${part}" for launchd StartCalendarInterval`,
      );
    }
    const numeric = Number(part);
    if (!Number.isSafeInteger(numeric) || numeric < min || numeric > max) {
      throw new LaunchdScheduleRefusal(
        `${fieldName} value ${part} is outside [${min}, ${max}]`,
      );
    }
    values.add(numeric);
  }
  if (values.size === 0) {
    throw new LaunchdScheduleRefusal(`empty ${fieldName} field in calendar schedule`);
  }
  return [...values].sort((left, right) => left - right);
}

function parseWeekdayToken(raw: string): readonly number[] {
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const mapped = WEEKDAY_BY_NAME[part.toLowerCase()];
    if (mapped === undefined) {
      throw new LaunchdScheduleRefusal(
        `unsupported weekday "${part}" for launchd StartCalendarInterval`,
      );
    }
    values.add(mapped);
  }
  return [...values].sort((left, right) => left - right);
}

function expandCalendarEntries(input: {
  weekdays: readonly number[] | null;
  months: readonly number[] | null;
  days: readonly number[] | null;
  hours: readonly number[] | null;
  minutes: readonly number[] | null;
}): LaunchdCalendarInterval[] {
  const weekdayOptions: readonly (number | undefined)[] = input.weekdays ?? [undefined];
  const monthOptions: readonly (number | undefined)[] = input.months ?? [undefined];
  const dayOptions: readonly (number | undefined)[] = input.days ?? [undefined];
  const hourOptions: readonly (number | undefined)[] = input.hours ?? [undefined];
  const minuteOptions: readonly (number | undefined)[] = input.minutes ?? [undefined];
  const total =
    weekdayOptions.length *
    monthOptions.length *
    dayOptions.length *
    hourOptions.length *
    minuteOptions.length;
  if (total > MAX_CALENDAR_INTERVAL_ENTRIES) {
    throw new LaunchdScheduleRefusal(
      `calendar schedule expands to ${total} StartCalendarInterval entries (max ${MAX_CALENDAR_INTERVAL_ENTRIES})`,
    );
  }
  const entries: LaunchdCalendarInterval[] = [];
  for (const month of monthOptions) {
    for (const day of dayOptions) {
      for (const weekday of weekdayOptions) {
        for (const hour of hourOptions) {
          for (const minute of minuteOptions) {
            entries.push({
              ...(month !== undefined ? { month } : {}),
              ...(day !== undefined ? { day } : {}),
              ...(weekday !== undefined ? { weekday } : {}),
              ...(hour !== undefined ? { hour } : {}),
              ...(minute !== undefined ? { minute } : {}),
            });
          }
        }
      }
    }
  }
  return entries;
}

function parseCalendarExpression(expression: string): LaunchdCalendarInterval[] {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    throw new LaunchdScheduleRefusal('calendar schedule expression must not be empty');
  }
  const shorthand = CALENDAR_SHORTHANDS[trimmed.toLowerCase()];
  if (shorthand !== undefined) return [shorthand];

  const tokens = trimmed.split(/\s+/u);
  if (tokens.length > 3) {
    throw new LaunchdScheduleRefusal(
      `calendar expression "${expression}" cannot be represented in launchd StartCalendarInterval`,
    );
  }

  let index = 0;
  let weekdays: readonly number[] | null = null;
  const first = tokens[index];
  if (first !== undefined && /^[A-Za-z,]+$/u.test(first)) {
    weekdays = parseWeekdayToken(first);
    index += 1;
  }

  let datePart: string | null = null;
  let timePart: string | null = null;
  const remaining = tokens.slice(index);
  if (remaining.length === 0) {
    throw new LaunchdScheduleRefusal(
      `calendar expression "${expression}" is missing a date or time specification`,
    );
  }
  if (remaining.length === 1) {
    const only = remaining[0];
    if (only?.includes('-')) {
      datePart = only;
      timePart = '00:00:00';
    } else if (only?.includes(':')) {
      datePart = '*-*-*';
      timePart = only;
    } else {
      throw new LaunchdScheduleRefusal(
        `unsupported calendar expression "${expression}" for launchd StartCalendarInterval`,
      );
    }
  } else if (remaining.length === 2) {
    datePart = remaining[0] ?? null;
    timePart = remaining[1] ?? null;
  } else {
    throw new LaunchdScheduleRefusal(
      `calendar expression "${expression}" contains unsupported extra tokens (such as timezones)`,
    );
  }

  if (datePart === null || timePart === null) {
    throw new LaunchdScheduleRefusal(`unsupported calendar expression "${expression}"`);
  }

  const dateFields = datePart.split('-');
  if (dateFields.length !== 3) {
    throw new LaunchdScheduleRefusal(
      `date "${datePart}" must have YYYY-MM-DD shape (with wildcard year "*") for launchd`,
    );
  }
  const [yearRaw, monthRaw, dayRaw] = dateFields;
  if (yearRaw !== '*') {
    throw new LaunchdScheduleRefusal(
      `launchd StartCalendarInterval does not support fixed year "${yearRaw}"`,
    );
  }
  if (monthRaw === undefined || dayRaw === undefined) {
    throw new LaunchdScheduleRefusal(
      `incomplete date "${datePart}" in calendar expression`,
    );
  }
  const months = parseNumericCalendarField(monthRaw, 1, 12, 'month');
  const days = parseNumericCalendarField(dayRaw, 1, 31, 'day');

  const timeFields = timePart.split(':');
  if (timeFields.length !== 2 && timeFields.length !== 3) {
    throw new LaunchdScheduleRefusal(
      `time "${timePart}" must have HH:MM or HH:MM:SS shape for launchd`,
    );
  }
  const [hourRaw, minuteRaw, secondRaw] = timeFields;
  if (hourRaw === undefined || minuteRaw === undefined) {
    throw new LaunchdScheduleRefusal(
      `incomplete time "${timePart}" in calendar expression`,
    );
  }
  if (secondRaw !== undefined && secondRaw !== '0' && secondRaw !== '00') {
    throw new LaunchdScheduleRefusal(
      `launchd StartCalendarInterval has minute granularity and cannot represent seconds "${secondRaw}"`,
    );
  }
  const hours = parseNumericCalendarField(hourRaw, 0, 23, 'hour');
  const minutes = parseNumericCalendarField(minuteRaw, 0, 59, 'minute');

  return expandCalendarEntries({ weekdays, months, days, hours, minutes });
}

/**
 * Translate a `SystemdSchedule` into `renderLaunchdPlist` schedule fields (`startInterval` or
 * `startCalendarInterval`). Fails closed on unrepresentable schedules.
 */
export function translateSystemdScheduleToLaunchd(schedule: SystemdSchedule):
  | { readonly startInterval: number }
  | {
      readonly startCalendarInterval: LaunchdCalendarInterval | LaunchdCalendarInterval[];
    } {
  if ('everyMs' in schedule) {
    if (
      !Number.isSafeInteger(schedule.everyMs) ||
      schedule.everyMs < 1_000 ||
      schedule.everyMs % 1_000 !== 0
    ) {
      throw new LaunchdScheduleRefusal(
        `launchd StartInterval requires a whole number of seconds >= 1 (received ${schedule.everyMs}ms)`,
      );
    }
    return { startInterval: schedule.everyMs / 1_000 };
  }

  const entries = parseCalendarExpression(schedule.calendar);
  if (entries.length === 1 && entries[0] !== undefined) {
    return { startCalendarInterval: entries[0] };
  }
  return { startCalendarInterval: entries };
}
