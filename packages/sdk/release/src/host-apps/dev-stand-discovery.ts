import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { withAnchoredFilePath } from '../../../src/anchored-path.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing, presenceOfSync } from '../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import { isReservedInfrastructureName } from '../contract/reserved-names.ts';
import { DeploymentRepositoryKeySchema } from '../contract/runtime-manifest.ts';
import { systemdTimerOf } from '../contract/systemd-schedule.ts';
import {
  isScheduledOneshotUnit,
  parseDevStandOwnership,
} from '../dev-stand/ownership-section.ts';
import { DEFAULT_QUICK_RUN_ENVIRONMENT } from '../quick-run/contract.ts';
import { RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';
import type { HostAppIdentity, HostAppsSnapshot } from './contract.ts';
import { type DiscoveredDevStandUnit, slugifyIdentityPart } from './discovered-unit.ts';
import {
  type ReleasePresentationRead,
  readHostAppDirectoryPresentationFromPassport,
  unavailablePassportPresentation,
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
const MAX_PASSPORT_ANCESTOR_DEPTH = 16;
const DEV_STAND_SERVICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.service$/;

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

/**
 * A stand's scheduled role is a one-shot service without `RemainAfterExit=yes` (a DEV job sets
 * `Type=oneshot` + `RemainAfterExit=yes` and has no timer, whereas a scheduled role omits
 * `RemainAfterExit=yes` and pairs with a `.timer` unit). Read from the service so a deleted timer
 * file still reads as missing rather than as a role that is not scheduled.
 */
function scheduledTimerOf(unit: string, bytes: Uint8Array): string | null {
  return isScheduledOneshotUnit(bytes) ? systemdTimerOf(unit) : null;
}

/**
 * Discover managed `systemd` DEV-stand and quick-run units from `[X-StitchDevKit-DevStand]` and
 * `[X-StitchDevKit-QuickRun]` unit files inside `systemdUnitDir`, deduplicated by unit name.
 */
export async function discoverManagedSystemdDevStands(input: {
  profileFile?: string;
  systemdUnitDir: string | null;
}): Promise<{ entries: DiscoveredDevStandUnit[]; errors: DevStandSnapshotError[] }> {
  const byUnit = new Map<string, DiscoveredDevStandUnit>();
  const errors: DevStandSnapshotError[] = [];

  if (input.systemdUnitDir !== null) {
    let filenames: string[] = [];
    try {
      filenames = readdirSync(input.systemdUnitDir);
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
      if (parsed.ownership !== null) {
        byUnit.set(name, {
          unit: name,
          validUnit: true,
          standId: parsed.ownership.id,
          declaredProjectId: null,
          projectRoot: parsed.ownership.root,
          roleId: parsed.ownership.role,
          timer: parsed.timer,
          management: 'declared',
          environment: parsed.ownership.environment ?? 'development',
        });
        continue;
      }
      if (parsed.quickRun !== null) byUnit.set(name, parsed.quickRun);
    }
  }

  return { entries: [...byUnit.values()], errors };
}

/**
 * Walk upward from a canonical process working directory to locate the nearest `.passport.json`
 * within the same repository and filesystem, stopping at `.git`, `$HOME`, `tmpdir`, or `/`.
 *
 * A non-missing `.passport.json` entry (including unreadable or symlinked entries) stops the walk
 * at that directory so the anchored reader fails closed instead of climbing past a broken file.
 */
export function resolveDevStandPassportRoot(canonicalRoot: string): string | null {
  const startStat = presenceOfSync(() => lstatSync(canonicalRoot));
  if (startStat.status !== 'ok') return null;
  const rootDev = startStat.value.dev;
  const homePresence = presenceOfSync(() => realpathSync(os.homedir()));
  const homeRoot = homePresence.status === 'ok' ? homePresence.value : null;
  const tmpPresence = presenceOfSync(() => realpathSync(os.tmpdir()));
  const tmpRoot = tmpPresence.status === 'ok' ? tmpPresence.value : null;

  let current = canonicalRoot;
  for (let depth = 0; depth <= MAX_PASSPORT_ANCESTOR_DEPTH; depth += 1) {
    const passportPresence = presenceOfSync(() =>
      lstatSync(path.join(current, RELEASE_PASSPORT_FILE)),
    );
    if (passportPresence.status !== 'absent') return current;

    const gitPresence = presenceOfSync(() => lstatSync(path.join(current, '.git')));
    if (gitPresence.status !== 'absent') return null;

    const parent = path.dirname(current);
    if (parent === current || parent === '/') return null;
    if (homeRoot !== null && parent === homeRoot) return null;
    if (tmpRoot !== null && parent === tmpRoot) return null;
    const parentStat = presenceOfSync(() => lstatSync(parent));
    if (parentStat.status !== 'ok' || parentStat.value.dev !== rootDev) return null;
    current = parent;
  }
  return null;
}

async function readDevStandProjectPassport(
  projectRoot: string,
  searchAncestors: boolean,
): Promise<DevStandProjectPassport> {
  let canonicalRoot: string | null = null;
  try {
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    // tolerates: a stand whose projectRoot no longer resolves simply falls back to declared metadata without presentation.
    return { projectId: null, repositoryId: null, presentation: null };
  }
  const passportRoot = searchAncestors
    ? resolveDevStandPassportRoot(canonicalRoot)
    : canonicalRoot;
  if (passportRoot === null) {
    return { projectId: null, repositoryId: null, presentation: null };
  }
  const passportFingerprint = await anchoredRegularFileFingerprint(
    passportRoot,
    RELEASE_PASSPORT_FILE,
    { maxBytes: PASSPORT_MAX_BYTES, singleLink: true },
  );
  const cachedPassport = devStandPassportCache.get(passportRoot, passportFingerprint);
  if (cachedPassport.hit) {
    if (cachedPassport.value.assetPath === null) return cachedPassport.value.passport;
    const currentAssetFp = await anchoredRegularFileFingerprint(
      passportRoot,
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
    const raw = await withAnchoredFilePath(passportRoot, RELEASE_PASSPORT_FILE, (file) =>
      readBoundedRegularBytes(file, PASSPORT_MAX_BYTES, { singleLink: true }),
    );
    written = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch (error) {
    // tolerates: missing .passport.json omits identity and presentation; refusal or unreadable passport keeps identity null and names the failure.
    return {
      projectId: null,
      repositoryId: null,
      presentation: unavailablePassportPresentation(
        passportRoot,
        DEV_STAND_ZERO_RELEASE_SHA,
        error,
      ),
    };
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
    passportRoot,
    DEV_STAND_ZERO_RELEASE_SHA,
    written,
  );
  const passport: DevStandProjectPassport = { projectId, repositoryId, presentation };
  if (passportFingerprint !== null) {
    const afterPassportFp = await anchoredRegularFileFingerprint(
      passportRoot,
      RELEASE_PASSPORT_FILE,
      { maxBytes: PASSPORT_MAX_BYTES, singleLink: true },
    );
    if (afterPassportFp === passportFingerprint) {
      const assetPath = presentation?.assetPath ?? null;
      const assetFingerprint =
        assetPath !== null && presentation?.presentation.asset?.status === 'available'
          ? await anchoredRegularFileFingerprint(passportRoot, assetPath, {
              singleLink: true,
            })
          : null;
      if (assetPath === null || assetFingerprint !== null) {
        devStandPassportCache.set(passportRoot, passportFingerprint, {
          assetPath,
          assetFingerprint,
          passport,
        });
      }
    }
  }
  return passport;
}

const AD_HOC_PASSPORT_KEY_PREFIX = 'ad-hoc\0';

/** Look up the loaded passport for one discovered DEV-stand or ad-hoc process entry. */
export function passportOfDevStandEntry(
  passports: ReadonlyMap<string, DevStandProjectPassport>,
  entry: Pick<DiscoveredDevStandUnit, 'projectRoot' | 'management'>,
): DevStandProjectPassport | undefined {
  if (entry.management === 'ad-hoc') {
    return (
      passports.get(`${AD_HOC_PASSPORT_KEY_PREFIX}${entry.projectRoot}`) ??
      passports.get(entry.projectRoot)
    );
  }
  return passports.get(entry.projectRoot);
}

/**
 * Read anchored `.passport.json` identity and presentation once per unique `(projectRoot, scope)`.
 * DEV stands read strictly at `projectRoot` (no upward traversal); ad-hoc processes walk upward
 * within their repository to locate a monorepo root `.passport.json`.
 */
export async function loadDevStandPassportsByRoot(
  entries: readonly DiscoveredDevStandUnit[],
): Promise<Map<string, DevStandProjectPassport>> {
  const requests = new Map<
    string,
    { readonly projectRoot: string; readonly searchAncestors: boolean }
  >();
  const devStandRoots = new Set<string>();
  for (const entry of entries) {
    const searchAncestors = entry.management === 'ad-hoc';
    const key = searchAncestors
      ? `${AD_HOC_PASSPORT_KEY_PREFIX}${entry.projectRoot}`
      : entry.projectRoot;
    if (!searchAncestors) devStandRoots.add(entry.projectRoot);
    if (!requests.has(key)) {
      requests.set(key, { projectRoot: entry.projectRoot, searchAncestors });
    }
  }
  const pairs = await Promise.all(
    [...requests.entries()].map(
      async ([key, req]): Promise<[string, string, boolean, DevStandProjectPassport]> => [
        key,
        req.projectRoot,
        req.searchAncestors,
        await readDevStandProjectPassport(req.projectRoot, req.searchAncestors),
      ],
    ),
  );
  const result = new Map<string, DevStandProjectPassport>();
  for (const [key, projectRoot, searchAncestors, passport] of pairs) {
    result.set(key, passport);
    if (searchAncestors && !devStandRoots.has(projectRoot)) {
      result.set(projectRoot, passport);
    }
  }
  return result;
}

/**
 * The deployment a discovered DEV-stand role belongs to: its project, its stand and the
 * development environment. A deployment is named without its role, so two roles of one stand
 * share it and no collision between roles can move it.
 */
export function devStandDeploymentOf(
  entry: DiscoveredDevStandUnit,
  passport: DevStandProjectPassport | undefined,
): { projectId: string; deploymentId: string; environment: string } {
  const declaredProject =
    entry.declaredProjectId !== null &&
    ProjectIdSchema.safeParse(entry.declaredProjectId).success
      ? entry.declaredProjectId
      : null;
  const projectId =
    declaredProject ??
    passport?.projectId ??
    slugifyIdentityPart(entry.declaredProjectId ?? entry.standId, 'stand');
  return {
    projectId,
    deploymentId: slugifyIdentityPart(entry.standId, 'stand'),
    environment:
      entry.environment ??
      (entry.management === 'ad-hoc' ? DEFAULT_QUICK_RUN_ENVIRONMENT : 'development'),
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
