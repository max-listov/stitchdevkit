import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { isReservedInfrastructureName } from '../contract/reserved-names.ts';
import { DEFAULT_QUICK_RUN_ENVIRONMENT } from '../quick-run/contract.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from '../supervisor/launchd-labels.ts';
import {
  parseLaunchdDevStandOwnership,
  parseLaunchdQuickRunOwnership,
} from '../supervisor/launchd-managed-ownership.ts';
import {
  devStandLaunchdLabel,
  devStandLaunchdPlistFilename,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
} from '../supervisor/launchd-managed-plist.ts';
import type { DevStandSnapshotError } from './dev-stand-discovery.ts';
import { adHocRoleId, type DiscoveredDevStandUnit } from './discovered-unit.ts';
import {
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from './stat-fingerprint-cache.ts';

const PLIST_FILE_MAX_BYTES = 1_048_576;
const PLIST_SUFFIX = '.plist';

export interface DiscoveredLaunchdDevStandEntry extends DiscoveredDevStandUnit {
  readonly label: string;
  readonly plistPath: string;
  readonly logPath: string;
  readonly kind: 'service' | 'job' | 'scheduled';
}

const launchdPlistDiscoveryCache =
  new BoundedStatFingerprintCache<DiscoveredLaunchdDevStandEntry | null>();

function isCandidateManagedLaunchdPlist(filename: string): boolean {
  if (
    !filename.endsWith(PLIST_SUFFIX) ||
    filename.includes('..') ||
    filename.includes('@') ||
    filename.includes('/')
  ) {
    return false;
  }
  const stem = filename.slice(0, -PLIST_SUFFIX.length);
  if (filename.startsWith(DEV_STAND_LAUNCHD_LABEL_PREFIX)) {
    const suffix = stem.slice(DEV_STAND_LAUNCHD_LABEL_PREFIX.length);
    return suffix.length > 0 && !isReservedInfrastructureName(suffix);
  }
  if (filename.startsWith(QUICK_RUN_LAUNCHD_LABEL_PREFIX)) {
    const suffix = stem.slice(QUICK_RUN_LAUNCHD_LABEL_PREFIX.length);
    return suffix.length > 0 && !isReservedInfrastructureName(suffix);
  }
  return false;
}

function projectManagedLaunchdPlist(
  candidatePath: string,
  filename: string,
  bytes: Uint8Array,
): DiscoveredLaunchdDevStandEntry | null {
  const devStand = parseLaunchdDevStandOwnership(bytes);
  if (devStand !== null) {
    if (
      devStandLaunchdPlistFilename(devStand.unit) !== filename ||
      isReservedInfrastructureName(devStand.unit) ||
      isReservedInfrastructureName(devStand.id)
    ) {
      return null;
    }
    const label = devStandLaunchdLabel(devStand.unit);
    return {
      label,
      plistPath: candidatePath,
      logPath: devStand.logPath,
      unit: label,
      validUnit: true,
      standId: devStand.id,
      declaredProjectId: null,
      projectRoot: devStand.root,
      roleId: devStand.role,
      timer: null,
      management: 'declared',
      environment: devStand.environment ?? 'development',
      kind: devStand.kind,
    };
  }

  const quickRun = parseLaunchdQuickRunOwnership(bytes);
  if (quickRun !== null) {
    if (
      quickRunLaunchdPlistFilename(quickRun.name) !== filename ||
      isReservedInfrastructureName(quickRun.name)
    ) {
      return null;
    }
    const label = quickRunLaunchdLabel(quickRun.name);
    return {
      label,
      plistPath: candidatePath,
      logPath: quickRun.logPath,
      unit: label,
      validUnit: true,
      standId: quickRun.name,
      declaredProjectId: quickRun.project ?? null,
      projectRoot: quickRun.cwd,
      roleId: adHocRoleId(quickRun.name),
      timer: null,
      management: 'ad-hoc',
      environment: quickRun.environment ?? DEFAULT_QUICK_RUN_ENVIRONMENT,
      kind: 'service',
    };
  }

  return null;
}

async function parseLaunchdManagedPlistFile(
  candidatePath: string,
  filename: string,
): Promise<DiscoveredLaunchdDevStandEntry | null> {
  const fingerprint = await regularFileFingerprint(candidatePath, {
    maxBytes: PLIST_FILE_MAX_BYTES,
  });
  const cached = launchdPlistDiscoveryCache.get(candidatePath, fingerprint);
  if (cached.hit) return cached.value;

  let bytes: Buffer;
  try {
    bytes = await readBoundedRegularBytes(candidatePath, PLIST_FILE_MAX_BYTES);
  } catch {
    // tolerates: symlinks, FIFOs, sockets, empty, oversized, or unreadable entries in launchdAgentsDir are ignored.
    return null;
  }

  const parsed = projectManagedLaunchdPlist(candidatePath, filename, bytes);
  if (fingerprint !== null) {
    const after = await regularFileFingerprint(candidatePath, {
      maxBytes: PLIST_FILE_MAX_BYTES,
    });
    if (after === fingerprint) {
      launchdPlistDiscoveryCache.set(candidatePath, fingerprint, parsed);
    }
  }
  return parsed;
}

/**
 * Discover managed macOS LaunchAgents owned by `devkit dev` (`dev-stand`) and
 * `devkit process` (`quick-run`) from `launchdAgentsDir` (`~/Library/LaunchAgents`).
 *
 * Non-regular files, symlinks, foreign plists, tampered markers, and reserved infrastructure
 * names are skipped safely. An absent `launchdAgentsDir` yields zero entries and zero errors;
 * non-ENOENT directory read failures surface a degraded `dev-stands-units` observation error.
 */
export async function discoverManagedLaunchdDevStands(input: {
  readonly launchdAgentsDir: string | null;
}): Promise<{
  entries: DiscoveredLaunchdDevStandEntry[];
  errors: DevStandSnapshotError[];
}> {
  const { launchdAgentsDir } = input;
  if (launchdAgentsDir === null) return { entries: [], errors: [] };

  const errors: DevStandSnapshotError[] = [];
  let filenames: string[] = [];
  try {
    filenames = await readdir(launchdAgentsDir);
  } catch (error) {
    // tolerates: absent launchdAgentsDir simply yields no agents; non-ENOENT directory errors degrade the snapshot.
    if (!isMissing(error)) {
      errors.push({ deployment: 'dev-stands-units', outcome: 'observation-failed' });
    }
    return { entries: [], errors };
  }

  const candidateNames = filenames.filter(isCandidateManagedLaunchdPlist).sort();
  const inspected = await Promise.all(
    candidateNames.map((filename) =>
      parseLaunchdManagedPlistFile(path.join(launchdAgentsDir, filename), filename),
    ),
  );

  const byUnit = new Map<string, DiscoveredLaunchdDevStandEntry>();
  for (const entry of inspected) {
    if (entry === null || byUnit.has(entry.unit)) continue;
    byUnit.set(entry.unit, entry);
  }

  return { entries: [...byUnit.values()], errors };
}
