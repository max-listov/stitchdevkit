import path from 'node:path';
import type {
  DependencyPin,
  SignedTarballDependency,
} from '../../quality/src/passport-rules-schema.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import { compareSemanticVersions, SemanticVersionSchema } from '../semantic-version.ts';
import { VENDORED_ARCHIVES_FILE, type VendoredArchive } from '../vendored-archives.ts';
import { versionOf } from '../vendored-release-assets.ts';
import type { LockedVersions } from './locked-versions.ts';
import {
  parseRangeForm,
  parseRegistrySpec,
  type RangeForm,
  type RegistrySpec,
  rangeFloor,
  rewriteRange,
} from './range-form.ts';
import {
  type RegistryConfig,
  type RegistryEndpoint,
  registryForPackage,
} from './registry-config.ts';
import {
  chooseByReleaseAge,
  heldByReleaseAge,
  type ReleaseAgePolicy,
  releaseAgeApplies,
} from './release-age.ts';
import {
  type RegistryMetadataFetcher,
  type RegistryPackageMetadata,
  RegistryPackageMissing,
} from './stable-registry.ts';
import type { UnparsedTarballRef } from './tarball-plan.ts';
import { overriddenPackages } from './unmanaged-fields.ts';
import {
  type HeldDependencyReport,
  lookupDependencyPin,
  type ManifestDocument,
  type PinnedDependencyReport,
  type PlannedDependencyChange,
  readUpgradeableSection,
  type SkippedDependencyReport,
  skippedSpecProtocol,
  UPGRADEABLE_SECTIONS,
  type UpgradeableDependencySection,
} from './upgrade-plan.ts';
import { chooseUpgradeTarget, type FreshVersionQuarantine } from './upgrade-target.ts';

/** One install root as the plan reads it. */
export interface InstallRootInput {
  readonly manifests: readonly ManifestDocument[];
  readonly registryConfig: RegistryConfig;
  readonly locked: LockedVersions;
}

interface Candidate {
  readonly doc: ManifestDocument;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly currentSpec: string;
  readonly spec: RegistrySpec;
  readonly form: RangeForm;
  readonly current: string;
  readonly endpoint: RegistryEndpoint;
  /** What overrides the dependency's version in the install root, when something does. */
  readonly overriddenBy: string | null;
}

export interface PlannedRoot {
  readonly changes: PlannedDependencyChange[];
  readonly pinned: PinnedDependencyReport[];
  readonly skipped: SkippedDependencyReport[];
  readonly held: HeldDependencyReport[];
  readonly tarballRefs: UnparsedTarballRef[];
  /** Outdated-check exemptions for packages upgraded within a major cap while a newer major exists. */
  readonly cappedOutdatedReasons: Map<string, string>;
}

/**
 * Packages whose major version must not jump ahead of a paired runtime package declared in the
 * same install root (for example `prisma` CLI 8 removed `prisma generate` while `@prisma/client`
 * remains on 7.x).
 */
const LOCKSTEP_MAJOR_PAIRS: ReadonlyArray<{
  readonly follower: string;
  readonly anchor: string;
}> = [{ follower: 'prisma', anchor: '@prisma/client' }];

interface MajorCap {
  readonly maxMajor: number;
  readonly anchor: string;
  readonly anchorVersion: string;
}

function majorOfVersion(version: string): number {
  return Number((version.split('+')[0]?.split('-')[0] ?? version).split('.')[0]);
}

function matchingVendoredArchive(input: {
  readonly projectRoot: string | undefined;
  readonly manifestAbsPath: string;
  readonly spec: string;
  readonly archives: readonly VendoredArchive[] | undefined;
}): VendoredArchive | null {
  if (input.projectRoot === undefined || input.archives === undefined) return null;
  const rawPath = input.spec.trim().replace(/^file:/u, '');
  const resolved = path.resolve(path.dirname(input.manifestAbsPath), rawPath);
  const basename = path.basename(resolved);
  for (const archive of input.archives) {
    const archiveDir = path.resolve(input.projectRoot, archive.directory);
    if (
      path.dirname(resolved) === archiveDir &&
      versionOf(archive.asset, basename) !== null
    ) {
      return archive;
    }
  }
  return null;
}

/** The version a dependency is at: the locked one when the range admits it, else the range floor. */
function currentVersion(locked: string | null, range: string, form: RangeForm): string {
  return locked !== null && Bun.semver.satisfies(locked, range)
    ? locked
    : rangeFloor(form);
}

function classify(
  root: InstallRootInput,
  pins: Readonly<Record<string, DependencyPin>> | undefined,
  tarballSources: Readonly<Record<string, SignedTarballDependency>> | undefined,
  vendoredArchives: readonly VendoredArchive[] | undefined,
  projectRoot: string | undefined,
  plan: PlannedRoot,
): Candidate[] {
  const candidates: Candidate[] = [];
  const overridden = overriddenPackages(root.manifests[0]);
  for (const doc of root.manifests) {
    for (const section of UPGRADEABLE_SECTIONS) {
      for (const [packageName, currentSpec] of Object.entries(
        readUpgradeableSection(doc, section) ?? {},
      )) {
        const where = { relativeManifestPath: doc.relativePath, section, packageName };
        const protocol = skippedSpecProtocol(currentSpec);
        if (protocol !== null) {
          if (
            protocol === 'file:' &&
            tarballSources !== undefined &&
            Object.hasOwn(tarballSources, packageName)
          ) {
            plan.tarballRefs.push({
              doc,
              section,
              packageName,
              currentSpec,
              overriddenBy: overridden.get(packageName) ?? null,
            });
            continue;
          }
          const vendored =
            protocol === 'file:' || protocol === 'local path'
              ? matchingVendoredArchive({
                  projectRoot,
                  manifestAbsPath: doc.absolutePath,
                  spec: currentSpec,
                  archives: vendoredArchives,
                })
              : null;
          plan.skipped.push({
            ...where,
            spec: currentSpec,
            reason:
              vendored !== null
                ? `vendored archive (${vendored.name}) managed by ${VENDORED_ARCHIVES_FILE}; run \`devkit vendored --update\``
                : `skipped ${protocol} spec`,
          });
          continue;
        }
        const pinMatch = lookupDependencyPin(pins, doc.workspaceRelDir, packageName);
        if (pinMatch !== null) {
          const changed = currentSpec !== pinMatch.pin.range;
          plan.pinned.push({
            ...where,
            workspaceRelDir: doc.workspaceRelDir,
            currentSpec,
            pinnedRange: pinMatch.pin.range,
            pinKey: pinMatch.key,
            reason: pinMatch.pin.reason,
            changed,
          });
          if (changed)
            plan.changes.push({
              ...where,
              workspaceRelDir: doc.workspaceRelDir,
              from: currentSpec,
              to: pinMatch.pin.range,
              kind: 'pinned',
              reason: pinMatch.pin.reason,
            });
          continue;
        }
        const spec = parseRegistrySpec(packageName, currentSpec);
        const form = parseRangeForm(spec.range);
        if (form === null) {
          plan.skipped.push({
            ...where,
            spec: currentSpec,
            reason:
              'not a single version or range devkit deps rewrites (a compound range, tag or wildcard); declare it in .passport.json rules.dependencies.pin or write a simple range',
          });
          continue;
        }
        candidates.push({
          doc,
          section,
          packageName,
          currentSpec,
          spec,
          form,
          current: currentVersion(
            root.locked.versionOf(doc.packageName, packageName),
            spec.range,
            form,
          ),
          endpoint: registryForPackage(spec.registryName, root.registryConfig),
          overriddenBy:
            overridden.get(packageName) ?? overridden.get(spec.registryName) ?? null,
        });
      }
    }
  }
  return candidates;
}

/**
 * Registry documents read once per registry and package: `latest` first, the whole document only
 * when it is needed, and the document with publish times when a quarantine applies.
 */
function metadataReader(fetcher: RegistryMetadataFetcher) {
  const cache = new Map<string, Promise<RegistryPackageMetadata>>();
  return (
    candidate: Candidate,
    depth: 'first' | 'full' | 'times',
  ): Promise<RegistryPackageMetadata> => {
    const key = `${depth} ${candidate.endpoint.url} ${candidate.spec.registryName}`;
    let entry = cache.get(key);
    if (entry === undefined) {
      entry = fetcher(candidate.spec.registryName, {
        registryUrl: candidate.endpoint.url,
        authorization: candidate.endpoint.authorization,
        ...(depth === 'first' ? {} : { full: true }),
        ...(depth === 'times' ? { publishTimes: true } : {}),
      });
      cache.set(key, entry);
    }
    return entry;
  };
}

/** The quarantine of fresh versions as one package's decision applies it. */
function quarantineOf(
  policy: ReleaseAgePolicy,
  packageName: string,
  metadata: RegistryPackageMetadata,
  now: number,
): FreshVersionQuarantine {
  return {
    held: (version) =>
      heldByReleaseAge({
        policy,
        packageName,
        version,
        publishedAt: metadata.time?.[version],
        now,
      }),
    rule: `install.minimumReleaseAge ${policy.minimumSeconds} s (${policy.source})`,
    choose: (versions) =>
      chooseByReleaseAge({
        policy,
        packageName,
        versions,
        publishedAt: (version) => metadata.time?.[version],
        now,
      }),
  };
}

async function chooseFor(
  candidate: Candidate,
  read: ReturnType<typeof metadataReader>,
  policy: ReleaseAgePolicy | null,
  now: number,
  maxMajor?: number,
) {
  const packageName = candidate.spec.registryName;
  if (releaseAgeApplies(policy, packageName)) {
    const metadata = await read(candidate, 'times');
    return chooseUpgradeTarget({
      current: candidate.current,
      metadata,
      quarantine: quarantineOf(policy, packageName, metadata, now),
      ...(maxMajor === undefined ? {} : { maxMajor }),
    });
  }
  const decision = chooseUpgradeTarget({
    current: candidate.current,
    metadata: await read(candidate, 'first'),
    ...(maxMajor === undefined ? {} : { maxMajor }),
  });
  return decision.kind === 'needs-full-metadata'
    ? chooseUpgradeTarget({
        current: candidate.current,
        metadata: await read(candidate, 'full'),
        ...(maxMajor === undefined ? {} : { maxMajor }),
      })
    : decision;
}

function majorCapReason(cap: MajorCap, cappedLatest: string): string {
  return `kept on major ${cap.maxMajor} to match ${cap.anchor} (${cap.anchorVersion}); latest ${cappedLatest} is a newer major`;
}

async function decide(
  candidate: Candidate,
  read: ReturnType<typeof metadataReader>,
  plan: PlannedRoot,
  policy: ReleaseAgePolicy | null,
  now: number,
  cap?: MajorCap,
) {
  const where = {
    relativeManifestPath: candidate.doc.relativePath,
    section: candidate.section,
    packageName: candidate.packageName,
  };
  const held = (reason: string) =>
    plan.held.push({
      ...where,
      spec: candidate.currentSpec,
      current: candidate.current,
      reason,
    });
  if (candidate.overriddenBy !== null) {
    held(
      `overridden by ${candidate.overriddenBy}: bun install takes the override's version, whatever this range says`,
    );
    return;
  }
  let decision: Awaited<ReturnType<typeof chooseFor>>;
  try {
    decision = await chooseFor(candidate, read, policy, now, cap?.maxMajor);
  } catch (error) {
    if (!(error instanceof RegistryPackageMissing)) throw error;
    held(
      `the registry has no package ${error.packageName}: HTTP 404 (${error.url}); it stays as written`,
    );
    return;
  }
  if (decision.kind === 'up-to-date') return;
  if (decision.kind !== 'upgrade') {
    if (
      decision.kind === 'stay' &&
      cap !== undefined &&
      decision.cappedLatest !== undefined
    ) {
      held(majorCapReason(cap, decision.cappedLatest));
      return;
    }
    held(
      decision.kind === 'stay'
        ? decision.reason
        : 'the registry answered only its latest version, twice',
    );
    return;
  }
  if (cap !== undefined && decision.cappedLatest !== undefined) {
    plan.cappedOutdatedReasons.set(
      candidate.packageName,
      majorCapReason(cap, decision.cappedLatest),
    );
  }
  const range =
    candidate.packageName === DEVKIT_PACKAGE_NAME
      ? decision.version
      : rewriteRange(candidate.form, decision.version);
  if (range === null) {
    held(`the range "${candidate.spec.range}" cannot name ${decision.version}`);
    return;
  }
  const to = candidate.spec.render(range);
  plan.changes.push({
    ...where,
    workspaceRelDir: candidate.doc.workspaceRelDir,
    from: candidate.currentSpec,
    to,
    kind: to === candidate.currentSpec ? 'refreshed' : 'upgraded',
    current: candidate.current,
    target: decision.version,
  });
}

/** Resolve the highest version an anchor package ends up at inside `root` after anchor planning. */
function resolvedAnchorVersion(
  root: InstallRootInput,
  plan: PlannedRoot,
  anchor: string,
): string | null {
  const versions: string[] = [];
  for (const change of plan.changes) {
    if (change.packageName !== anchor) continue;
    if (
      change.target !== undefined &&
      SemanticVersionSchema.safeParse(change.target).success
    ) {
      versions.push(change.target);
      continue;
    }
    const form = parseRangeForm(parseRegistrySpec(anchor, change.to).range);
    if (form !== null) versions.push(rangeFloor(form));
  }
  for (const doc of root.manifests) {
    for (const section of UPGRADEABLE_SECTIONS) {
      const spec = readUpgradeableSection(doc, section)?.[anchor];
      if (spec === undefined) continue;
      const locked = root.locked.versionOf(doc.packageName, anchor);
      const parsed = parseRegistrySpec(anchor, spec);
      const form = parseRangeForm(parsed.range);
      if (form !== null) {
        versions.push(currentVersion(locked, parsed.range, form));
      } else if (locked !== null && SemanticVersionSchema.safeParse(locked).success) {
        versions.push(locked);
      }
    }
  }
  if (versions.length === 0) return null;
  return versions.sort((left, right) => compareSemanticVersions(right, left))[0] ?? null;
}

function majorCapFor(
  packageName: string,
  root: InstallRootInput,
  plan: PlannedRoot,
): MajorCap | undefined {
  const pair = LOCKSTEP_MAJOR_PAIRS.find((entry) => entry.follower === packageName);
  if (pair === undefined) return undefined;
  const anchorVersion = resolvedAnchorVersion(root, plan, pair.anchor);
  if (anchorVersion === null) return undefined;
  return {
    maxMajor: majorOfVersion(anchorVersion),
    anchor: pair.anchor,
    anchorVersion,
  };
}

/** Plan every registry dependency of one install root and collect declared `file:` tarball refs. */
export async function planInstallRoot(input: {
  readonly root: InstallRootInput;
  readonly pins: Readonly<Record<string, DependencyPin>> | undefined;
  readonly tarballSources?: Readonly<Record<string, SignedTarballDependency>>;
  readonly vendoredArchives?: readonly VendoredArchive[];
  readonly projectRoot?: string;
  readonly fetchRegistryMetadata: RegistryMetadataFetcher;
  readonly concurrency: number;
  /** The time a quarantine of fresh versions is judged at. */
  readonly now: number;
}): Promise<PlannedRoot> {
  const plan: PlannedRoot = {
    changes: [],
    pinned: [],
    skipped: [],
    held: [],
    tarballRefs: [],
    cappedOutdatedReasons: new Map(),
  };
  const candidates = classify(
    input.root,
    input.pins,
    input.tarballSources,
    input.vendoredArchives,
    input.projectRoot,
    plan,
  );
  const read = metadataReader(input.fetchRegistryMetadata);
  const followerNames = new Set(LOCKSTEP_MAJOR_PAIRS.map((pair) => pair.follower));
  const primary = candidates.filter(
    (candidate) => !followerNames.has(candidate.packageName),
  );
  const followers = candidates.filter((candidate) =>
    followerNames.has(candidate.packageName),
  );
  const runBatch = async (
    batch: readonly Candidate[],
    capFor?: (candidate: Candidate) => MajorCap | undefined,
  ): Promise<void> => {
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (
        let candidate = batch[cursor++];
        candidate !== undefined;
        candidate = batch[cursor++]
      )
        await decide(
          candidate,
          read,
          plan,
          input.root.registryConfig.releaseAge,
          input.now,
          capFor?.(candidate),
        );
    };
    const workers = Math.max(1, Math.min(input.concurrency, batch.length));
    await Promise.all(Array.from({ length: workers }, worker));
  };
  await runBatch(primary);
  await runBatch(followers, (candidate) =>
    majorCapFor(candidate.packageName, input.root, plan),
  );
  return plan;
}
