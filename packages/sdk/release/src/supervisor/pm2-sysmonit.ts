import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isMissing } from '../../../src/fs-presence.ts';

/** File inside `PM2_HOME` that stores `pm2 set <module>:<key> <value>` settings. */
export const PM2_MODULE_CONF_FILE = 'module_conf.json';

/**
 * Exact value PM2 7.1+ requires to disable its built-in `SysMetrics` worker.
 *
 * `lib/Worker.js` compares `pm2_conf.sysmonit != 'false'`. In JavaScript, boolean `false != 'false'`
 * evaluates to `true`, so only the string `'false'` disables the 30-second `df`/`mount` collector.
 */
export const PM2_SYSMONIT_DISABLED_VALUE = 'false';

export type Pm2SysmonitConfigState =
  | { status: 'disabled'; file: string }
  | { status: 'enabled-by-default'; file: string }
  | { status: 'enabled'; file: string; value: unknown; reason: string }
  | { status: 'unreadable'; file: string; reason: string };

class Pm2SysmonitConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Pm2SysmonitConfigError';
  }
}

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a PM2 version ships the built-in `SysMetrics` worker (introduced in PM2 7.1.0). */
export function pm2VersionHasSysMetrics(version: string): boolean {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 7 || (major === 7 && minor >= 1);
}

/** Operator command that disables PM2 7.1+ `SysMetrics` and reloads the running daemon. */
export function pm2SysmonitRemediation(pm2Home?: string): string {
  const prefix = pm2Home ? `PM2_HOME=${JSON.stringify(pm2Home)} ` : '';
  return `${prefix}pm2 set pm2:sysmonit false && ${prefix}pm2 update`;
}

/** Inspect `<pm2Home>/module_conf.json` to verify whether `pm2:sysmonit` is disabled. */
export async function readPm2SysmonitConfig(
  pm2Home: string,
): Promise<Pm2SysmonitConfigState> {
  const file = path.join(pm2Home, PM2_MODULE_CONF_FILE);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { status: 'enabled-by-default', file };
    return {
      status: 'unreadable',
      file,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      status: 'unreadable',
      file,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!isPlainRecord(parsed)) {
    return {
      status: 'unreadable',
      file,
      reason: 'module_conf.json root must be a JSON object',
    };
  }
  const pm2Section = parsed.pm2;
  if (pm2Section === undefined) return { status: 'enabled-by-default', file };
  if (!isPlainRecord(pm2Section)) {
    return {
      status: 'enabled',
      file,
      value: pm2Section,
      reason: 'pm2 section is not a JSON object',
    };
  }
  const sysmonit = pm2Section.sysmonit;
  if (sysmonit === undefined) return { status: 'enabled-by-default', file };
  if (sysmonit === PM2_SYSMONIT_DISABLED_VALUE) return { status: 'disabled', file };
  if (sysmonit === false) {
    return {
      status: 'enabled',
      file,
      value: sysmonit,
      reason:
        "boolean false does not satisfy PM2's != 'false' check; use the string 'false'",
    };
  }
  return {
    status: 'enabled',
    file,
    value: sysmonit,
    reason: `pm2.sysmonit is ${JSON.stringify(sysmonit)}, not '${PM2_SYSMONIT_DISABLED_VALUE}'`,
  };
}

/**
 * Atomically write `"pm2": { "sysmonit": "false" }` into `<pm2Home>/module_conf.json` while
 * preserving unrelated settings. Refuses to overwrite an unreadable or malformed config file.
 */
export async function writePm2SysmonitDisabled(
  pm2Home: string,
): Promise<{ changed: boolean; file: string }> {
  const file = path.join(pm2Home, PM2_MODULE_CONF_FILE);
  let current: Record<string, unknown> = {};
  try {
    const raw = await readFile(file, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      throw new Pm2SysmonitConfigError(
        `pm2-sysmonit-config-unreadable: ${file} root must be a JSON object`,
      );
    }
    current = parsed;
  } catch (error) {
    if (!isMissing(error)) {
      if (error instanceof Pm2SysmonitConfigError) throw error;
      throw new Pm2SysmonitConfigError(
        `pm2-sysmonit-config-unreadable: ${file} (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
  }
  const existingPm2 = current.pm2;
  if (
    isPlainRecord(existingPm2) &&
    existingPm2.sysmonit === PM2_SYSMONIT_DISABLED_VALUE
  ) {
    return { changed: false, file };
  }
  const nextPm2: Record<string, unknown> = isPlainRecord(existingPm2)
    ? { ...existingPm2, sysmonit: PM2_SYSMONIT_DISABLED_VALUE }
    : { sysmonit: PM2_SYSMONIT_DISABLED_VALUE };
  const next: Record<string, unknown> = { ...current, pm2: nextPm2 };
  await mkdir(pm2Home, { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(next, null, 4)}\n`, { mode: 0o644 });
  return { changed: true, file };
}
