import type { DevkitBackupOutput, WorkBackupStatus } from './contract.ts';

type Check = Extract<DevkitBackupOutput, { schema: 'work-backup-check/v1' }>;

const HOUR = 3_600;

export const DEFAULT_AWAKE_HOURS = 3;
export const DEFAULT_HOURS = 24;

/**
 * Whether the last whole copy is recent enough, as this machine sees it: by the time it was awake, because a laptop that
 * slept has changed nothing, and with patience while the store cannot be reached, which a trip does. Every hour that went
 * by is counted beside the store (`watchChecks`), so one late copy is one alarm; `hours` counts them here too.
 *
 * `message` goes to an observer and from there to other machines, so it names no path. What the last try said, which
 * may name a file, is in `lastTry`.
 */
export function judgeFreshness(input: {
  status: WorkBackupStatus | null;
  store: string;
  now: Date;
  awake: number;
  awakeHours: number;
  hours?: number | undefined;
}): Check {
  const { status, now, awake } = input;
  const code = status?.last.code ?? null;
  const because = code === null ? '' : `; the last try ended with ${code}`;
  const lastTry = status?.last.said ?? null;
  const success = status?.store === input.store ? status.success : null;
  if (success === null)
    return {
      schema: 'work-backup-check/v1',
      ok: false,
      value: null,
      message: `no whole copy has been made${because}`,
      lastTry,
      lastSuccess: null,
      hours: null,
      awakeHours: null,
    };
  const hours = Math.max(0, now.getTime() - Date.parse(success.at)) / 1000 / HOUR;
  /* The clock began again: the machine was restarted since, and what it counted before is not known. */
  const awakeHours =
    Math.min(awake >= success.awake ? awake - success.awake : awake, hours * HOUR) / HOUR;
  const measured = {
    schema: 'work-backup-check/v1',
    value: Number(awakeHours.toFixed(2)),
    lastTry,
    lastSuccess: success.at,
    hours: Number(hours.toFixed(2)),
    awakeHours: Number(awakeHours.toFixed(2)),
  } as const;
  if (input.hours !== undefined && hours > input.hours)
    return {
      ...measured,
      ok: false,
      message: `the last whole copy is ${hours.toFixed(1)} hours old, over ${input.hours}${because}`,
    };
  if (awakeHours <= input.awakeHours)
    return { ...measured, ok: true, message: 'the last whole copy is recent' };
  if (code === 'work-backup-store-unreachable')
    return {
      ...measured,
      ok: true,
      message: `the store cannot be reached; the last whole copy is ${hours.toFixed(1)} hours old`,
    };
  return {
    ...measured,
    ok: false,
    message: `awake for ${awakeHours.toFixed(1)} hours since the last whole copy, over ${input.awakeHours}${because}`,
  };
}

/** The two checks of an observer that reads `file` and `command` checks: one beside the store, one on this machine. */
export function watchChecks(input: {
  machine: string;
  storeFolder: string;
  command: string;
  hours: number;
}): Extract<DevkitBackupOutput, { schema: 'work-backup-watch/v1' }> {
  const slug = input.machine.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const shared = {
    enabled: true,
    severity: 'warning',
    intervalSec: 300,
    forSec: 0,
    failThreshold: 1,
    cooldownSec: HOUR,
    recoverForSec: 120,
    labels: {},
  };
  return {
    schema: 'work-backup-watch/v1',
    store: {
      id: `work-backup-${slug}-age`,
      title: `Copy of the unpublished work of ${input.machine}`,
      ...shared,
      type: 'file',
      path: `${input.storeFolder}/last-success`,
      mode: 'mtimeAge',
      missingAllowed: false,
      maxAgeSec: input.hours * HOUR,
    },
    machine: {
      id: `work-backup-${slug}`,
      title: `Copy of the unpublished work of ${input.machine}`,
      ...shared,
      type: 'command',
      run: `${input.command} backup check --json`,
      requires: '',
      parse: 'json',
      publishJsonResult: true,
      unit: 'h',
      timeoutMs: 10_000,
    },
  };
}
