import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import { DeploymentRepositoryKeySchema } from '../contract/runtime-manifest.ts';
import { parseDevStandOwnership } from '../dev-stand/render.ts';
import { readNodeDevStandsPolicy } from '../node/dev-stands/policy-store.ts';
import { RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';
import type { HostAppIdentity, HostAppsSnapshot } from './contract.ts';
import {
  type ReleasePresentationRead,
  readHostAppDirectoryPresentationFromPassport,
} from './presentation.ts';
import { selector } from './row-projection.ts';

export const DEV_STAND_ZERO_RELEASE_SHA = '0'.repeat(40);
const UNIT_FILE_MAX_BYTES = 1_048_576;
const PASSPORT_MAX_BYTES = 1_048_576;
const DEV_STAND_SERVICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.service$/;
const IDENTITY_SLUG_PATTERN = /^[a-z0-9-]+$/;

const PassportIdentitySchema = z.object({ identity: PassportRepositoryIdentitySchema });

export type DevStandSnapshotError = HostAppsSnapshot['errors'][number];

export interface DiscoveredDevStandUnit {
  unit: string;
  validUnit: boolean;
  standId: string;
  declaredProjectId: string | null;
  projectRoot: string;
  roleId: string;
}

export interface DevStandProjectPassport {
  projectId: string | null;
  repositoryId: string | null;
  presentation: ReleasePresentationRead | null;
}

function isReservedUnitName(name: string): boolean {
  return (
    name.includes('@') ||
    name === 'stitchdevkit.service' ||
    name.startsWith('stitchdevkit-') ||
    name.startsWith('stitchdevkit.') ||
    name.startsWith('stitchdevkit_') ||
    name.startsWith('stitchwire')
  );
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
    const policy = await readNodeDevStandsPolicy(input.profileFile);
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
    for (const name of filenames.sort()) {
      if (!isValidDevStandServiceUnit(name)) continue;
      const candidatePath = path.join(input.systemdUnitDir, name);
      let bytes: Buffer;
      try {
        bytes = await readBoundedRegularBytes(candidatePath, UNIT_FILE_MAX_BYTES);
      } catch {
        // tolerates: symlinks, FIFOs, sockets, empty, oversized, or unreadable entries in systemdUnitDir are ignored.
        continue;
      }
      const ownership = parseDevStandOwnership(bytes);
      if (ownership === null || byUnit.has(name)) continue;
      byUnit.set(name, {
        unit: name,
        validUnit: true,
        standId: ownership.id,
        declaredProjectId: null,
        projectRoot: ownership.root,
        roleId: ownership.role,
      });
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
  return { projectId, repositoryId, presentation };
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

/** Derive a valid, collision-free `HostAppIdentity` for one discovered `systemd` DEV-stand role. */
export function resolveDevStandIdentity(
  entry: DiscoveredDevStandUnit,
  passport: DevStandProjectPassport | undefined,
  usedSelectors: Set<string>,
): HostAppIdentity {
  const declaredProject =
    entry.declaredProjectId !== null &&
    ProjectIdSchema.safeParse(entry.declaredProjectId).success
      ? entry.declaredProjectId
      : null;
  const projectId =
    passport?.projectId ??
    declaredProject ??
    slugifyIdentityPart(entry.declaredProjectId ?? entry.standId, 'stand');
  const deploymentId = slugifyIdentityPart(entry.standId, 'stand');
  const baseTargetId = slugifyIdentityPart(entry.roleId, 'role');
  const environment = 'development';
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
