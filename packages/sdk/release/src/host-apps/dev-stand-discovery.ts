import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import { isReservedInfrastructureName } from '../contract/reserved-names.ts';
import { DeploymentRepositoryKeySchema } from '../contract/runtime-manifest.ts';
import { systemdTimerOf } from '../contract/systemd-schedule.ts';
import { parseDevStandOwnership } from '../dev-stand/ownership-section.ts';
import { readNodeDevStandsPolicy } from '../node/dev-stands/policy-store.ts';
import { RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';
import type { HostAppIdentity, HostAppsSnapshot } from './contract.ts';
import {
  type ReleasePresentationRead,
  readHostAppDirectoryPresentationFromPassport,
} from './presentation.ts';
import { discoverQuickRunUnitFromBytes } from './quick-run-discovery.ts';
import { selector } from './row-projection.ts';
import {
  anchoredRegularFileFingerprint,
  BoundedStatFingerprintCache,
  regularFileFingerprint,
} from './stat-fingerprint-cache.ts';

export const DEV_STAND_ZERO_RELEASE_SHA = '0'.repeat(40);
const UNIT_FILE_MAX_BYTES = 1_048_576;
const PASSPORT_MAX_BYTES = 1_048_576;
const DEV_STAND_SERVICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.service$/;
const IDENTITY_SLUG_PATTERN = /^[a-z0-9-]+$/;

interface ParsedServiceUnitFile {
  timer: string | null;
  ownership: ReturnType<typeof parseDevStandOwnership>;
  quickRun: DiscoveredDevStandUnit | null;
}

const unitFileDiscoveryCache = new BoundedStatFingerprintCache<ParsedServiceUnitFile>();
const devStandPassportCache = new BoundedStatFingerprintCache<{
  assetPath: string | null;
  assetFingerprint: string | null;
  passport: DevStandProjectPassport;
}>();

async function parseDevStandUnitFile(
  candidatePath: string,
  name: string,
): Promise<ParsedServiceUnitFile | null> {
  const fingerprint = await regularFileFingerprint(candidatePath, {
    maxBytes: UNIT_FILE_MAX_BYTES,
  });
  const cached = unitFileDiscoveryCache.get(candidatePath, fingerprint);
  if (cached.hit) return cached.value;
  let bytes: Buffer;
  try {
    bytes = await readBoundedRegularBytes(candidatePath, UNIT_FILE_MAX_BYTES);
  } catch {
    // tolerates: symlinks, FIFOs, sockets, empty, oversized, or unreadable entries in systemdUnitDir are ignored.
    return null;
  }
  const ownership = parseDevStandOwnership(bytes);
  const parsed: ParsedServiceUnitFile = {
    timer: scheduledTimerOf(name, bytes),
    ownership,
    quickRun: ownership === null ? discoverQuickRunUnitFromBytes(name, bytes) : null,
  };
  if (fingerprint !== null) {
    const after = await regularFileFingerprint(candidatePath, {
      maxBytes: UNIT_FILE_MAX_BYTES,
    });
    if (after === fingerprint) {
      unitFileDiscoveryCache.set(candidatePath, fingerprint, parsed);
    }
  }
  return parsed;
}

const PassportIdentitySchema = z.object({ identity: PassportRepositoryIdentitySchema });

export type DevStandSnapshotError = HostAppsSnapshot['errors'][number];

export interface DiscoveredDevStandUnit {
  unit: string;
  validUnit: boolean;
  standId: string;
  declaredProjectId: string | null;
  projectRoot: string;
  roleId: string;
  /** The timer of a scheduled role, whose service runs once per instant; `null` for one that stays up. */
  timer: string | null;
  /** Observation environment (`'development'` for DEV stands, `'quick-run'` for single-command units). */
  environment?: 'development' | 'quick-run';
}

export interface DevStandProjectPassport {
  projectId: string | null;
  repositoryId: string | null;
  presentation: ReleasePresentationRead | null;
}

/** A template unit, or a name DevKit or StitchWire keeps for itself. */
function isReservedUnitName(name: string): boolean {
  return name.includes('@') || isReservedInfrastructureName(name);
}

function isValidDevStandServiceUnit(name: string): boolean {
  return (
    DEV_STAND_SERVICE_UNIT_PATTERN.test(name) &&
    !name.includes('..') &&
    !isReservedUnitName(name)
  );
}

function normalizeDeclaredServiceUnit(rawUnit: string): {
  unit: string;
  validUnit: boolean;
} {
  const normalized = !rawUnit.includes('.') ? `${rawUnit}.service` : rawUnit;
  return { unit: normalized, validUnit: isValidDevStandServiceUnit(normalized) };
}

/**
 * A stand's scheduled role is a one-shot service without `RemainAfterExit=yes` (a DEV job sets
 * `Type=oneshot` + `RemainAfterExit=yes` and has no timer, whereas a scheduled role omits
 * `RemainAfterExit=yes` and pairs with a `.timer` unit). Read from the service so a deleted timer
 * file still reads as missing rather than as a role that is not scheduled.
 */
function scheduledTimerOf(unit: string, bytes: Uint8Array): string | null {
  const lines = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes)
    .split('\n')
    .map((line) => line.trim());
  if (!lines.includes('Type=oneshot')) return null;
  if (lines.includes('RemainAfterExit=yes')) return null;
  return systemdTimerOf(unit);
}

function slugifyIdentityPart(raw: string, fallbackPrefix: string): string {
  if (IDENTITY_SLUG_PATTERN.test(raw)) return raw;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  const suffix = sha256Hex(raw).slice(0, 8);
  return cleaned.length > 0 ? `${cleaned}-${suffix}` : `${fallbackPrefix}-${suffix}`;
}

/**
 * Discover managed `systemd` DEV-stand units from `dev-stands.json` (`kind: 'systemd'` roles only)
 * and `[X-StitchDevKit-DevStand]` unit files inside `systemdUnitDir`, deduplicated by unit name.
 */
export async function discoverManagedSystemdDevStands(input: {
  profileFile: string;
  systemdUnitDir: string | null;
}): Promise<{ entries: DiscoveredDevStandUnit[]; errors: DevStandSnapshotError[] }> {
  const byUnit = new Map<string, DiscoveredDevStandUnit>();
  const errors: DevStandSnapshotError[] = [];

  try {
    const policy = await readNodeDevStandsPolicy(input.profileFile, {
      systemdUnitDir: input.systemdUnitDir,
    });
    if (policy !== null) {
      for (const stand of policy.stands) {
        for (const role of stand.roles) {
          if (role.kind !== 'systemd') continue;
          const { unit, validUnit } = normalizeDeclaredServiceUnit(role.unit);
          if (byUnit.has(unit)) continue;
          byUnit.set(unit, {
            unit,
            validUnit,
            standId: stand.id,
            declaredProjectId: stand.projectId,
            projectRoot: stand.projectRoot,
            roleId: role.id,
            timer: null,
          });
        }
      }
    }
  } catch {
    // tolerates: malformed or unreadable dev-stands.json surfaces as a degraded snapshot error rather than failing the whole read.
    errors.push({ deployment: 'dev-stands-policy', outcome: 'observation-failed' });
  }

  if (input.systemdUnitDir !== null) {
    let filenames: string[] = [];
    try {
      filenames = await readdir(input.systemdUnitDir);
    } catch (error) {
      // tolerates: absent systemdUnitDir simply yields no unit files; non-ENOENT directory errors degrade the snapshot.
      if (!isMissing(error)) {
        errors.push({ deployment: 'dev-stands-units', outcome: 'observation-failed' });
      }
    }
    const validNames = filenames.filter(isValidDevStandServiceUnit).sort();
    const inspected = await Promise.all(
      validNames.map(async (name) => ({
        name,
        parsed: await parseDevStandUnitFile(
          path.join(input.systemdUnitDir ?? '', name),
          name,
        ),
      })),
    );
    for (const { name, parsed } of inspected) {
      if (parsed === null) continue;
      /*
       * A unit `dev-stands.json` already names keeps the policy's stand and role, and takes from
       * its file the one fact the policy does not state: whether it is a scheduled role's service,
       * whose timer decides its line (`scheduled`, not `stopped`, between runs).
       */
      const declared = byUnit.get(name);
      if (declared) {
        if (declared.timer === null)
          byUnit.set(name, { ...declared, timer: parsed.timer });
        continue;
      }
      if (parsed.ownership !== null) {
        byUnit.set(name, {
          unit: name,
          validUnit: true,
          standId: parsed.ownership.id,
          declaredProjectId: null,
          projectRoot: parsed.ownership.root,
          roleId: parsed.ownership.role,
          timer: parsed.timer,
        });
        continue;
      }
      if (parsed.quickRun !== null) byUnit.set(name, parsed.quickRun);
    }
  }

  return { entries: [...byUnit.values()], errors };
}

async function readDevStandProjectPassport(
  projectRoot: string,
): Promise<DevStandProjectPassport> {
  let canonicalRoot: string | null = null;
  try {
    canonicalRoot = await realpath(projectRoot);
  } catch {
    // tolerates: a stand whose projectRoot no longer resolves simply falls back to declared metadata without presentation.
    return { projectId: null, repositoryId: null, presentation: null };
  }
  const passportFingerprint = await anchoredRegularFileFingerprint(
    canonicalRoot,
    RELEASE_PASSPORT_FILE,
    { maxBytes: PASSPORT_MAX_BYTES, singleLink: true },
  );
  const cachedPassport = devStandPassportCache.get(canonicalRoot, passportFingerprint);
  if (cachedPassport.hit) {
    if (cachedPassport.value.assetPath === null) return cachedPassport.value.passport;
    const currentAssetFp = await anchoredRegularFileFingerprint(
      canonicalRoot,
      cachedPassport.value.assetPath,
      { singleLink: true },
    );
    if (
      currentAssetFp !== null &&
      currentAssetFp === cachedPassport.value.assetFingerprint
    ) {
      return cachedPassport.value.passport;
    }
  }
  let written: unknown;
  try {
    const raw = await withAnchoredFilePath(canonicalRoot, RELEASE_PASSPORT_FILE, (file) =>
      readBoundedRegularBytes(file, PASSPORT_MAX_BYTES, { singleLink: true }),
    );
    written = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    // tolerates: missing, symlinked, or unreadable .passport.json omits passport identity and presentation.
    return { projectId: null, repositoryId: null, presentation: null };
  }
  const parsedIdentity = PassportIdentitySchema.safeParse(written);
  let projectId: string | null = null;
  let repositoryId: string | null = null;
  if (parsedIdentity.success) {
    const rawRepo = parsedIdentity.data.identity.repositoryId;
    const repoCheck = DeploymentRepositoryKeySchema.safeParse(rawRepo);
    if (repoCheck.success) repositoryId = repoCheck.data;
    const rawProject =
      parsedIdentity.data.identity.project ?? rawRepo.split('/').at(-1) ?? '';
    if (ProjectIdSchema.safeParse(rawProject).success) projectId = rawProject;
  }
  const presentation = await readHostAppDirectoryPresentationFromPassport(
    canonicalRoot,
    DEV_STAND_ZERO_RELEASE_SHA,
    written,
  );
  const passport: DevStandProjectPassport = { projectId, repositoryId, presentation };
  if (passportFingerprint !== null) {
    const afterPassportFp = await anchoredRegularFileFingerprint(
      canonicalRoot,
      RELEASE_PASSPORT_FILE,
      { maxBytes: PASSPORT_MAX_BYTES, singleLink: true },
    );
    if (afterPassportFp === passportFingerprint) {
      const assetPath = presentation?.assetPath ?? null;
      const assetFingerprint =
        assetPath !== null && presentation?.presentation.asset?.status === 'available'
          ? await anchoredRegularFileFingerprint(canonicalRoot, assetPath, {
              singleLink: true,
            })
          : null;
      if (assetPath === null || assetFingerprint !== null) {
        devStandPassportCache.set(canonicalRoot, passportFingerprint, {
          assetPath,
          assetFingerprint,
          passport,
        });
      }
    }
  }
  return passport;
}

/** Read anchored `.passport.json` identity and presentation once per unique `projectRoot`. */
export async function loadDevStandPassportsByRoot(
  entries: readonly DiscoveredDevStandUnit[],
): Promise<Map<string, DevStandProjectPassport>> {
  const uniqueRoots = [...new Set(entries.map((entry) => entry.projectRoot))];
  const pairs = await Promise.all(
    uniqueRoots.map(
      async (root): Promise<[string, DevStandProjectPassport]> => [
        root,
        await readDevStandProjectPassport(root),
      ],
    ),
  );
  return new Map(pairs);
}

/**
 * The deployment a discovered DEV-stand role belongs to: its project, its stand and the
 * development environment. A deployment is named without its role, so two roles of one stand
 * share it and no collision between roles can move it.
 */
export function devStandDeploymentOf(
  entry: DiscoveredDevStandUnit,
  passport: DevStandProjectPassport | undefined,
): { projectId: string; deploymentId: string; environment: 'development' | 'quick-run' } {
  const declaredProject =
    entry.declaredProjectId !== null &&
    ProjectIdSchema.safeParse(entry.declaredProjectId).success
      ? entry.declaredProjectId
      : null;
  const projectId =
    passport?.projectId ??
    declaredProject ??
    slugifyIdentityPart(entry.declaredProjectId ?? entry.standId, 'stand');
  return {
    projectId,
    deploymentId: slugifyIdentityPart(entry.standId, 'stand'),
    environment: entry.environment ?? 'development',
  };
}

/**
 * The row identity of one discovered `systemd` DEV-stand role on the node: its deployment and a
 * target named after the role, suffixed by the unit's digest and then a counter when a row the
 * node already holds (`usedSelectors`, which this adds to) has the same selector.
 */
export function hostAppIdentityOfDevStandUnit(
  entry: DiscoveredDevStandUnit,
  passport: DevStandProjectPassport | undefined,
  usedSelectors: Set<string>,
): HostAppIdentity {
  const { projectId, deploymentId, environment } = devStandDeploymentOf(entry, passport);
  const baseTargetId = slugifyIdentityPart(entry.roleId, 'role');
  let candidate: HostAppIdentity = {
    schemaVersion: 1,
    projectId,
    deploymentId,
    environment,
    targetId: baseTargetId,
  };
  if (usedSelectors.has(selector(candidate))) {
    const hashed = `${baseTargetId}-${sha256Hex(entry.unit).slice(0, 8)}`;
    candidate = {
      schemaVersion: 1,
      projectId,
      deploymentId,
      environment,
      targetId: hashed,
    };
    let counter = 2;
    while (usedSelectors.has(selector(candidate))) {
      candidate = {
        schemaVersion: 1,
        projectId,
        deploymentId,
        environment,
        targetId: `${hashed}-${counter}`,
      };
      counter += 1;
    }
  }
  usedSelectors.add(selector(candidate));
  return candidate;
}
