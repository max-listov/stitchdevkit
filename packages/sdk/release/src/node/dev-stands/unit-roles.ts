import { readdirSync } from 'node:fs';
import path from 'node:path';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { isReservedInfrastructureName } from '../../contract/reserved-names.ts';
import { systemdTimerOf } from '../../contract/systemd-schedule.ts';
import type { DevStandLifecycle } from '../../dev-stand/lifecycle-contract.ts';
import { readBoundedRegularFileNoFollow } from '../../dev-stand/ownership.ts';
import {
  inspectDevStandUnit,
  isScheduledOneshotUnit,
  parseDevStandOwnership,
} from '../../dev-stand/ownership-section.ts';
import {
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from '../../host-apps/stat-fingerprint-cache.ts';
import { DevStandIdSchema, type DevStandRoleDeclaration } from './contract.ts';
import { DevStandError } from './errors.ts';

const DEV_STAND_SERVICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.service$/;
const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const MIN_ROLE_TIMEOUT_MS = 200;
const MAX_ROLE_TIMEOUT_MS = 600_000;
const MAX_ROLE_ID_LENGTH = 128;

export interface DiscoveredUnitRole {
  standId: string;
  root: string;
  role: DevStandRoleDeclaration;
  lifecycle: DevStandLifecycle | null;
  lifecycleCanonical: string | null;
}

function isValidDevStandServiceUnit(name: string): boolean {
  return (
    DEV_STAND_SERVICE_UNIT_PATTERN.test(name) &&
    !name.includes('..') &&
    !name.includes('@') &&
    !isReservedInfrastructureName(name)
  );
}

function parseUnitStopTimeoutMs(bytes: Uint8Array): number {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  let parsedMs: number | null = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('TimeoutStopSec=')) continue;
    const rawValue = line.slice('TimeoutStopSec='.length).trim();
    const match = /^(\d+)(ms|s)?$/u.exec(rawValue);
    if (match === null) continue;
    const amount = Number.parseInt(match[1] ?? '', 10);
    if (!Number.isSafeInteger(amount)) continue;
    const candidateMs = match[2] === 'ms' ? amount : amount * 1_000;
    if (candidateMs >= MIN_ROLE_TIMEOUT_MS && candidateMs <= MAX_ROLE_TIMEOUT_MS) {
      parsedMs = candidateMs;
    }
  }
  return parsedMs ?? DEFAULT_STOP_TIMEOUT_MS;
}

function parseUnitWorkingDirectory(bytes: Uint8Array): string | undefined {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  let found: string | undefined;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('WorkingDirectory=')) continue;
    let value = line.slice('WorkingDirectory='.length).trim();
    if (value.startsWith('-')) value = value.slice(1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (AbsolutePathSchema.safeParse(value).success) {
      found = path.resolve(value);
    }
  }
  return found;
}

/**
 * How the unit's own command runs Next.js: `next dev` or the `dev` script of the package, `next start`
 * or the standalone server. A command that says neither answers `undefined`.
 */
function parseUnitNextMode(bytes: Uint8Array): DevStandRoleDeclaration['nextMode'] {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  let mode: DevStandRoleDeclaration['nextMode'];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('ExecStart=')) continue;
    const words = line
      .slice('ExecStart='.length)
      .split(/\s+/)
      .map((word) => word.replace(/^["']|["']$/g, ''));
    const after = (name: string) =>
      words.flatMap((word, index) =>
        path.basename(word) === name ? [words[index + 1]] : [],
      );
    if (
      after('next').includes('start') ||
      words.some((word) => word.endsWith('standalone/server.js'))
    )
      mode = 'build';
    else if (after('next').includes('dev') || after('run').includes('dev')) mode = 'dev';
  }
  return mode;
}

interface CachedUnitRole {
  readonly role: DiscoveredUnitRole | null;
  readonly timerPath: string | null;
  readonly timerFingerprint: string | null;
}

const unitRoleCache = new BoundedStatFingerprintCache<CachedUnitRole>();

function listUnitDirSync(systemdUnitDir: string): string[] {
  try {
    return readdirSync(systemdUnitDir).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/**
 * List installed service unit names whose `[X-StitchDevKit-DevStand]` ownership section matches
 * `root`, without failing on malformed `Lifecycle=` metadata in unrelated stands so `devkit apps`
 * and `app-control` can still operate on healthy stands or remove a broken one.
 */
export async function listInstalledDevStandUnitsByRoot(
  systemdUnitDir: string,
  root: string,
): Promise<string[]> {
  const names = listUnitDirSync(systemdUnitDir);
  const units: string[] = [];
  for (const name of names) {
    if (!isValidDevStandServiceUnit(name)) continue;
    const read = await readBoundedRegularFileNoFollow(path.join(systemdUnitDir, name));
    if (read.status !== 'present') continue;
    const ownership = parseDevStandOwnership(read.bytes);
    if (ownership !== null && ownership.root === root) {
      units.push(name);
    }
  }
  return units;
}

/** The `devkit dev` units installed in `unitDir`, each with the stand, role and optional lifecycle metadata. */
export async function scanDevStandUnitRoles(
  systemdUnitDir: string,
): Promise<DiscoveredUnitRole[]> {
  let names: string[];
  try {
    names = listUnitDirSync(systemdUnitDir);
  } catch (error) {
    throw new DevStandError(
      'policy-unreadable',
      `dev stand unit directory IO failed: ${systemdUnitDir}`,
      { cause: error },
    );
  }
  const discovered: DiscoveredUnitRole[] = [];
  for (const name of names) {
    if (!isValidDevStandServiceUnit(name)) continue;
    const unitPath = path.join(systemdUnitDir, name);
    const fingerprint = await regularFileFingerprint(unitPath);
    const cached = unitRoleCache.get(unitPath, fingerprint);
    if (cached.hit) {
      const entry = cached.value;
      if (entry.timerPath === null) {
        if (entry.role !== null) discovered.push(entry.role);
        continue;
      }
      const currentTimerFp = await regularFileFingerprint(entry.timerPath);
      if (currentTimerFp === entry.timerFingerprint) {
        if (entry.role !== null) discovered.push(entry.role);
        continue;
      }
    }
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status !== 'present') continue;
    const inspected = inspectDevStandUnit(read.bytes);
    if (inspected.status === 'absent') {
      if (
        fingerprint !== null &&
        (await regularFileFingerprint(unitPath)) === fingerprint
      ) {
        unitRoleCache.set(unitPath, fingerprint, {
          role: null,
          timerPath: null,
          timerFingerprint: null,
        });
      }
      continue;
    }
    if (inspected.status === 'invalid') {
      throw new DevStandError(
        'policy-unreadable',
        `${unitPath} has invalid dev stand ownership or lifecycle metadata: ${inspected.detail}`,
      );
    }
    const { ownership, lifecycle, lifecycleCanonical } = inspected;
    if (
      !DevStandIdSchema.safeParse(ownership.id).success ||
      ownership.role.length > MAX_ROLE_ID_LENGTH ||
      !AbsolutePathSchema.safeParse(ownership.root).success
    ) {
      throw new DevStandError(
        'policy-unreadable',
        `${unitPath} has invalid dev stand identity or root`,
      );
    }
    let unit = name;
    let timerPath: string | null = null;
    let timerFingerprint: string | null = null;
    if (isScheduledOneshotUnit(read.bytes)) {
      const timerName = systemdTimerOf(name);
      timerPath = path.join(systemdUnitDir, timerName);
      timerFingerprint = await regularFileFingerprint(timerPath);
      const timerRead = await readBoundedRegularFileNoFollow(timerPath);
      if (timerRead.status === 'absent') {
        if (
          fingerprint !== null &&
          timerFingerprint === null &&
          (await regularFileFingerprint(unitPath)) === fingerprint
        ) {
          unitRoleCache.set(unitPath, fingerprint, {
            role: null,
            timerPath,
            timerFingerprint: null,
          });
        }
        continue;
      }
      if (timerRead.status === 'refused') {
        throw new DevStandError(
          'policy-unreadable',
          `${timerPath} is unreadable or not a regular file: ${timerRead.reason}`,
        );
      }
      const timerInspected = inspectDevStandUnit(timerRead.bytes);
      if (timerInspected.status !== 'valid') {
        throw new DevStandError(
          'policy-unreadable',
          `${timerPath} has invalid dev stand ownership or lifecycle metadata`,
        );
      }
      const timerOwnership = timerInspected.ownership;
      if (
        timerOwnership.id !== ownership.id ||
        timerOwnership.role !== ownership.role ||
        timerOwnership.root !== ownership.root
      ) {
        throw new DevStandError(
          'policy-unreadable',
          `${timerPath} ownership disagrees with ${unitPath}`,
        );
      }
      if (lifecycleCanonical !== timerInspected.lifecycleCanonical) {
        throw new DevStandError(
          'policy-unreadable',
          `${timerPath} lifecycle metadata disagrees with ${unitPath}`,
        );
      }
      unit = timerName;
    }
    const workingDirectory = parseUnitWorkingDirectory(read.bytes);
    const nextMode = parseUnitNextMode(read.bytes);
    const found: DiscoveredUnitRole = {
      standId: ownership.id,
      root: ownership.root,
      role: {
        kind: 'systemd',
        id: ownership.role,
        unit,
        ...(workingDirectory === undefined ? {} : { workingDirectory }),
        ...(nextMode === undefined ? {} : { nextMode }),
        stopTimeoutMs: parseUnitStopTimeoutMs(read.bytes),
        startTimeoutMs: DEFAULT_START_TIMEOUT_MS,
      },
      lifecycle,
      lifecycleCanonical,
    };
    if (
      fingerprint !== null &&
      (await regularFileFingerprint(unitPath)) === fingerprint &&
      (timerPath === null ||
        (timerFingerprint !== null &&
          (await regularFileFingerprint(timerPath)) === timerFingerprint))
    ) {
      unitRoleCache.set(unitPath, fingerprint, {
        role: found,
        timerPath,
        timerFingerprint,
      });
    }
    discovered.push(found);
  }
  return discovered;
}
