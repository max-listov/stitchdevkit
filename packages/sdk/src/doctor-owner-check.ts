import { readlink } from 'node:fs/promises';
import {
  OwnerFileError,
  readOwnerFile,
  type StampEnvironment,
} from '../quality/src/document-stamp-zone.ts';
import { timeZoneProblem } from '../quality/src/document-time.ts';
import { currentProcessEnvironment } from './command.ts';
import type { DoctorCheck } from './doctor-schema.ts';

const DEFAULT_LOCALTIME_PATH = '/etc/localtime';
const ZONEINFO_SEGMENT = /\/zoneinfo(?:\.[^/]+)?\/(.+)$/u;

export interface OwnerFileCheckOptions {
  readonly environment?: StampEnvironment;
  readonly platform?: NodeJS.Platform;
  readonly localtimePath?: string;
}

/** Extracts an IANA zone name from a `/etc/localtime` symlink target, or `null` when none is recognizable. */
export function parseZoneinfoSymlinkTarget(target: string): string | null {
  const match = ZONEINFO_SEGMENT.exec(target);
  if (!match) return null;
  const candidate = match[1]?.replace(/^\/+|\/+$/gu, '') ?? '';
  if (candidate.length === 0) return null;
  return timeZoneProblem(candidate) === null ? candidate : null;
}

async function readLocaltimeZone(localtimePath: string): Promise<string | null> {
  try {
    const target = await readlink(localtimePath);
    return parseZoneinfoSymlinkTarget(target);
  } catch {
    // tolerates: absent or non-symlink /etc/localtime leaves macOS timezone drift check skipped rather than failing a valid owner file.
    return null;
  }
}

/**
 * Checks the account owner file (`owner.json`): exists, readable, valid JSON/schema and valid
 * IANA time zone; on macOS also warns when the declared zone diverges from `/etc/localtime`.
 */
export async function ownerFileCheck(
  options: OwnerFileCheckOptions = {},
): Promise<DoctorCheck> {
  const environment = options.environment ?? currentProcessEnvironment();
  const platform = options.platform ?? process.platform;
  const localtimePath = options.localtimePath ?? DEFAULT_LOCALTIME_PATH;

  try {
    const resolved = await readOwnerFile(environment);
    if (platform === 'darwin') {
      const systemZone = await readLocaltimeZone(localtimePath);
      if (systemZone !== null && systemZone !== resolved.timeZone) {
        return {
          id: 'owner-file',
          status: 'warning',
          blocking: false,
          detail: `owner file ${resolved.file} declares ${resolved.timeZone}, while ${localtimePath} is ${systemZone}; update the owner file if you moved`,
        };
      }
      if (systemZone !== null) {
        return {
          id: 'owner-file',
          status: 'passed',
          blocking: false,
          detail: `owner file ${resolved.file} declares ${resolved.timeZone} (matches ${localtimePath})`,
        };
      }
    }
    return {
      id: 'owner-file',
      status: 'passed',
      blocking: false,
      detail: `owner file ${resolved.file} declares ${resolved.timeZone}`,
    };
  } catch (error) {
    if (error instanceof OwnerFileError) {
      if (error.code === 'owner-file-missing') {
        return {
          id: 'owner-file',
          status: 'warning',
          blocking: false,
          detail: `${error.message} (document stamps fall back to the system time zone)`,
        };
      }
      return {
        id: 'owner-file',
        status: 'failed',
        blocking: true,
        detail: error.message,
      };
    }
    throw error;
  }
}
