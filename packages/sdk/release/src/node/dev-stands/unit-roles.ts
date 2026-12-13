import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull, readdirOrEmpty } from '../../../../src/fs-presence.ts';
import { isReservedInfrastructureName } from '../../contract/reserved-names.ts';
import { systemdTimerOf } from '../../contract/systemd-schedule.ts';
import { readBoundedRegularFileNoFollow } from '../../dev-stand/ownership.ts';
import { parseDevStandOwnership } from '../../dev-stand/ownership-section.ts';
import type { DevStandRoleDeclaration, NodeDevStandDeclaration } from './contract.ts';

const DEFAULT_SYSTEMD_UNIT_DIR = '/etc/systemd/system';
const DEV_STAND_SERVICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.service$/;
const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const MIN_ROLE_TIMEOUT_MS = 200;
const MAX_ROLE_TIMEOUT_MS = 600_000;
const MAX_ROLES_PER_STAND = 32;

interface DiscoveredUnitRole {
  standId: string;
  root: string;
  role: DevStandRoleDeclaration;
}

function isValidDevStandServiceUnit(name: string): boolean {
  return (
    DEV_STAND_SERVICE_UNIT_PATTERN.test(name) &&
    !name.includes('..') &&
    !name.includes('@') &&
    !isReservedInfrastructureName(name)
  );
}

function isOneshotService(bytes: Uint8Array): boolean {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return text.split('\n').some((line) => line.trim() === 'Type=oneshot');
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

async function resolveStandLookupRoots(projectRoot: string): Promise<Set<string>> {
  const resolved = path.resolve(projectRoot);
  const roots = new Set<string>([resolved]);
  const stat = await lstatOrNull(projectRoot);
  if (stat === null || stat.isSymbolicLink()) return roots;
  try {
    roots.add(await realpath(projectRoot));
  } catch {
    // tolerates: project root removed or unreachable while resolving canonical path; raw path remains in set.
  }
  return roots;
}

/** The `devkit-dev` units installed in `unitDir`, each with the stand and role its ownership section names. */
export async function scanDevStandUnitRoles(
  systemdUnitDir: string,
): Promise<DiscoveredUnitRole[]> {
  const names = (await readdirOrEmpty(systemdUnitDir)).sort();
  const discovered: DiscoveredUnitRole[] = [];
  for (const name of names) {
    if (!isValidDevStandServiceUnit(name)) continue;
    const read = await readBoundedRegularFileNoFollow(path.join(systemdUnitDir, name));
    if (read.status !== 'present') continue;
    const ownership = parseDevStandOwnership(read.bytes);
    if (ownership === null) continue;
    let unit = name;
    if (isOneshotService(read.bytes)) {
      const timerName = systemdTimerOf(name);
      const timerRead = await readBoundedRegularFileNoFollow(
        path.join(systemdUnitDir, timerName),
      );
      if (timerRead.status !== 'present') continue;
      const timerOwnership = parseDevStandOwnership(timerRead.bytes);
      if (
        timerOwnership === null ||
        timerOwnership.id !== ownership.id ||
        timerOwnership.role !== ownership.role ||
        timerOwnership.root !== ownership.root
      ) {
        continue;
      }
      unit = timerName;
    }
    discovered.push({
      standId: ownership.id,
      root: ownership.root,
      role: {
        kind: 'systemd',
        id: ownership.role,
        unit,
        stopTimeoutMs: parseUnitStopTimeoutMs(read.bytes),
        startTimeoutMs: DEFAULT_START_TIMEOUT_MS,
      },
    });
  }
  return discovered;
}

/**
 * For every stand in `dev-stands.json` that omitted `roles`, derive its roles from installed
 * `devkit-dev` units whose `[X-StitchDevKit-DevStand]` section matches both `Id` and `Root`.
 */
export async function resolveOmittedStandRoles(input: {
  stands: readonly NodeDevStandDeclaration[];
  omittedRolesStandIds: ReadonlySet<string>;
  systemdUnitDir?: string | null;
}): Promise<NodeDevStandDeclaration[]> {
  if (input.omittedRolesStandIds.size === 0 || input.systemdUnitDir === null) {
    return [...input.stands];
  }
  const unitDir = input.systemdUnitDir ?? DEFAULT_SYSTEMD_UNIT_DIR;
  const discovered = await scanDevStandUnitRoles(unitDir);
  const resolvedStands: NodeDevStandDeclaration[] = [];
  for (const stand of input.stands) {
    if (!input.omittedRolesStandIds.has(stand.id)) {
      resolvedStands.push(stand);
      continue;
    }
    const matchingRoots = await resolveStandLookupRoots(stand.projectRoot);
    const derived = discovered
      .filter((entry) => entry.standId === stand.id && matchingRoots.has(entry.root))
      .map((entry) => entry.role)
      .sort((a, b) => a.id.localeCompare(b.id) || a.unit.localeCompare(b.unit))
      .slice(0, MAX_ROLES_PER_STAND);
    resolvedStands.push({ ...stand, roles: derived });
  }
  return resolvedStands;
}
