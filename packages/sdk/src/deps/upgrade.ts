import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { parsePassport } from '../../quality/src/passport.ts';
import { validatePassportDependencyPins } from '../../quality/src/passport-dependencies.ts';
import { validatePassportDependencyTarballs } from '../../quality/src/passport-dependency-tarballs.ts';
import type {
  DependenciesPolicy,
  DependencyPin,
} from '../../quality/src/passport-rules-schema.ts';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import {
  ambientEnvironmentWithoutInspector,
  type CommandOutcome,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../command.ts';
import { orNullWhenAbsent } from '../fs-presence.ts';
import { programNameOf } from '../process-names.ts';
import { withSharedUmask } from '../shared-umask.ts';
import { readVendoredArchives } from '../vendored-archives.ts';
import { planBiomeSchemaSync, writeBiomeSchemaUpdates } from './biome-schema-sync.ts';
import type { Environment } from './config-values.ts';
import { projectInstallRoots } from './install-boundaries.ts';
import { readLockedVersions, type SecondCopy } from './locked-versions.ts';
import {
  type ExemptedOutdatedRow,
  evaluateOutdatedRows,
  type OutdatedPackageRow,
  parseBunOutdatedStdout,
} from './outdated-check.ts';
import {
  readRegistryConfig,
  registryForPackage,
  type UnreadConfigFile,
} from './registry-config.ts';
import {
  fetchNpmRegistryMetadata,
  type RegistryMetadataFetcher,
  type RegistryPackageMetadata,
} from './stable-registry.ts';
import {
  downloadVerifiedTarballWrites,
  planTarballUpgrades,
  type TarballArchiveUpdateReport,
  type UnparsedTarballRef,
} from './tarball-plan.ts';
import { unmanagedEntries } from './unmanaged-fields.ts';
import {
  type InstallRootInput,
  type PlannedRoot,
  planInstallRoot,
} from './upgrade-candidates.ts';
import {
  assertPlanNeverDowngrades,
  discoverProjectManifests,
  type HeldDependencyReport,
  type ManifestDocument,
  type PinnedDependencyReport,
  type PlannedDependencyChange,
  renderUpdatedManifest,
  type SkippedDependencyReport,
  UPGRADEABLE_SECTIONS,
} from './upgrade-plan.ts';
import {
  DepsUpgradeRestoreFailed,
  DepsUpgradeRolledBack,
  type FileBefore,
  fileBefore,
  LOCKFILES,
  restoreChangedFiles,
} from './upgrade-rollback.ts';

const MAX_PASSPORT_BYTES = 1_048_576;
const DEFAULT_REGISTRY_CONCURRENCY = 8;
const COMMAND_TIMEOUT_MS = 300_000;
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;

export type DepsCommandRunner = (input: {
  readonly argv: readonly [executable: string, ...args: string[]];
  readonly cwd: string;
}) => Promise<CommandOutcome>;

interface UpgradeDependenciesOptions {
  readonly cwd: string;
  readonly dryRun?: boolean;
  readonly fetchRegistryMetadata?: RegistryMetadataFetcher;
  readonly runCommand?: DepsCommandRunner;
  readonly concurrency?: number;
  /** The environment `bun install` would see: registry variables, `HOME`, `XDG_CONFIG_HOME`, `GH_TOKEN`. */
  readonly environment?: Environment;
  /** The time a quarantine of fresh versions (`install.minimumReleaseAge`) is judged at. */
  readonly now?: () => number;
  /** Optional GitHub Releases API base URL (defaults to `https://api.github.com`; loopback HTTP allowed in tests). */
  readonly githubApiBaseUrl?: string;
  /** Optional abort signal bounding outbound signed-release fetches. */
  readonly signal?: AbortSignal;
}

export interface UpgradeDependenciesResult {
  readonly status: 'ok' | 'outdated-remaining';
  readonly root: string;
  readonly dryRun: boolean;
  readonly hasWorkspaces: boolean;
  /** Every install root upgraded, relative to the project root (`.` for the root itself). */
  readonly installRoots: string[];
  readonly manifestsScanned: number;
  readonly manifestsUpdated: string[];
  readonly changes: PlannedDependencyChange[];
  /** Signed `file:` tarball archives updated (or planned in `--dry-run`). */
  readonly tarballs: TarballArchiveUpdateReport[];
  readonly pinned: PinnedDependencyReport[];
  readonly skipped: SkippedDependencyReport[];
  /** Dependencies left where they are because nothing above their current version qualifies. */
  readonly held: HeldDependencyReport[];
  /** Configuration files that exist and could not be read, passed over as `bun install` does. */
  readonly configNotRead: UnreadConfigFile[];
  readonly outdatedExempted: ExemptedOutdatedRow[];
  readonly remainingUnpinnedStable: OutdatedPackageRow[];
  /** Second copies the written lockfiles hold; `null` in a dry run, which writes no lockfile. */
  readonly secondCopies: InstallRootSecondCopy[] | null;
}

export interface InstallRootSecondCopy extends SecondCopy {
  /** Relative to the project root, `.` for the root itself. */
  readonly installRoot: string;
}

function resolveBunExecutable(): string {
  const base = programNameOf(process.execPath);
  return base === 'bun' || base === 'bun.exe' ? process.execPath : 'bun';
}

async function runDepsSubprocess(input: {
  readonly argv: readonly [executable: string, ...args: string[]];
  readonly cwd: string;
}): Promise<CommandOutcome> {
  return await runFiniteCommand({
    argv: input.argv,
    cwd: input.cwd,
    environment: ambientEnvironmentWithoutInspector({ NO_COLOR: '1' }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: MAX_COMMAND_OUTPUT_BYTES } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
}

async function loadValidatedPassportDependencies(
  root: string,
): Promise<DependenciesPolicy | undefined> {
  const passportText = await readBoundedRegularFileOrNull(
    path.join(root, PASSPORT_FILE),
    MAX_PASSPORT_BYTES,
  );
  if (passportText === null) return undefined;
  const passport = parsePassport({ text: passportText, root });
  const pinViolations = await validatePassportDependencyPins(root, passport.rules);
  if (pinViolations.length > 0) {
    throw new Error(
      `${PASSPORT_FILE} rules.dependencies.pin validation failed: ${pinViolations
        .map((violation) => violation.message)
        .join('; ')}`,
    );
  }
  const tarballViolations = await validatePassportDependencyTarballs(
    root,
    passport.rules,
  );
  if (tarballViolations.length > 0) {
    throw new Error(
      `${PASSPORT_FILE} rules.dependencies.tarballs validation failed: ${tarballViolations
        .map((violation) => violation.message)
        .join('; ')}`,
    );
  }
  return passport.rules?.dependencies;
}

interface ReadInstallRoot extends InstallRootInput {
  readonly installRoot: string;
  readonly hasWorkspaces: boolean;
}

async function readInstallRoot(
  projectRoot: string,
  installRoot: string,
  environment: Environment,
): Promise<ReadInstallRoot> {
  const { manifests, hasWorkspaces } = await discoverProjectManifests(
    projectRoot,
    installRoot,
  );
  return {
    installRoot,
    hasWorkspaces,
    manifests,
    registryConfig: await readRegistryConfig({ installRoot, environment }),
    locked: await readLockedVersions(installRoot),
  };
}

function byPosition(
  left: { relativeManifestPath: string; section: string; packageName: string },
  right: { relativeManifestPath: string; section: string; packageName: string },
): number {
  return (
    left.relativeManifestPath.localeCompare(right.relativeManifestPath) ||
    left.section.localeCompare(right.section) ||
    left.packageName.localeCompare(right.packageName)
  );
}

async function writeManifests(
  manifests: readonly ManifestDocument[],
  changes: readonly PlannedDependencyChange[],
): Promise<string[]> {
  const written: string[] = [];
  for (const doc of manifests) {
    const updates = changes.filter(
      (change) =>
        change.relativeManifestPath === doc.relativePath && change.kind !== 'refreshed',
    );
    if (updates.length === 0) continue;
    const existingMode = (await stat(doc.absolutePath)).mode & 0o777;
    await writeFileAtomic(doc.absolutePath, renderUpdatedManifest(doc, updates), {
      mode: existingMode || 0o644,
    });
    written.push(doc.relativePath);
  }
  return written;
}

/** Install, move refreshed dependencies within their ranges, and read what `bun outdated` still reports. */
async function installAndVerify(input: {
  readonly root: ReadInstallRoot;
  readonly plan: PlannedRoot;
  readonly runCommand: DepsCommandRunner;
  readonly pins: Readonly<Record<string, DependencyPin>> | undefined;
  readonly fetchRegistryMetadata: RegistryMetadataFetcher;
  readonly metadataCache: Map<string, RegistryPackageMetadata>;
}) {
  const { root, runCommand } = input;
  const bun = resolveBunExecutable();
  const cwd = root.installRoot;
  requireExitZero(
    await withSharedUmask(() => runCommand({ argv: [bun, 'install'], cwd })),
    'bun install',
  );
  const refreshed = [
    ...new Set(
      input.plan.changes
        .filter((change) => change.kind === 'refreshed')
        .map((change) => change.packageName),
    ),
  ].sort();
  if (refreshed.length > 0)
    requireExitZero(
      await runCommand({
        argv: [bun, 'update', ...(root.hasWorkspaces ? ['-r'] : []), ...refreshed],
        cwd,
      }),
      `bun update ${root.hasWorkspaces ? '-r ' : ''}${refreshed.join(' ')}`,
    );
  const outdatedArgv: readonly [string, ...string[]] = root.hasWorkspaces
    ? [bun, 'outdated', '-r']
    : [bun, 'outdated'];
  const outdated = await runCommand({ argv: outdatedArgv, cwd });
  requireExitZero(outdated, `bun ${outdatedArgv.slice(1).join(' ')}`);
  return await evaluateOutdatedRows({
    rows: parseBunOutdatedStdout(commandText(outdated, 'stdout', { trim: false })),
    pins: input.pins,
    manifests: root.manifests,
    metadataCache: input.metadataCache,
    fetchRegistryMetadata: input.fetchRegistryMetadata,
    registryFor: (registryName) => registryForPackage(registryName, root.registryConfig),
    skippedReasons: new Map(
      input.plan.skipped
        .filter((entry) =>
          UPGRADEABLE_SECTIONS.some((section) => section === entry.section),
        )
        .map((entry) => [entry.packageName, entry.reason]),
    ),
    heldReasons: new Map([
      ...input.plan.held.map((entry) => [entry.packageName, entry.reason] as const),
      ...input.plan.cappedOutdatedReasons.entries(),
    ]),
  });
}

/**
 * Upgrade the dependencies of every install root of the project (the root with its workspaces,
 * and each root its DevKit declarations name) to the newest stable, non-deprecated version above
 * the one each has, keeping the form of each range and honoring `.passport.json`
 * `rules.dependencies.pin`. No version below the current one is ever written
 * (`assertPlanNeverDowngrades`). Then `bun install`, `bun update` for ranges that already admit
 * the newer version, and `bun outdated`, whose remaining unpinned stable updates fail the run.
 */
export async function upgradeDependencies(
  options: UpgradeDependenciesOptions,
): Promise<UpgradeDependenciesResult> {
  const root = path.resolve(options.cwd);
  const dryRun = options.dryRun === true;
  const fetchRegistryMetadata = options.fetchRegistryMetadata ?? fetchNpmRegistryMetadata;
  const runCommand = options.runCommand ?? runDepsSubprocess;
  const concurrency = options.concurrency ?? DEFAULT_REGISTRY_CONCURRENCY;
  const environment = options.environment ?? Bun.env;

  const dependenciesPolicy = await loadValidatedPassportDependencies(root);
  const pins = dependenciesPolicy?.pin;
  const tarballSources = dependenciesPolicy?.tarballs;
  // tolerates: malformed or absent .devkit/vendored-archives.json never blocks npm dependency upgrades.
  const vendoredArchives = (await readVendoredArchives(root).catch(() => null))?.archives;
  const bearerToken =
    environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || undefined;
  const realProjectRoot = (await orNullWhenAbsent(() => realpath(root))) ?? root;

  const roots: ReadInstallRoot[] = [];
  for (const installRoot of await projectInstallRoots(root))
    roots.push(await readInstallRoot(root, installRoot, environment));
  const plans: PlannedRoot[] = [];
  for (const installRoot of roots)
    plans.push(
      await planInstallRoot({
        root: installRoot,
        pins,
        ...(tarballSources !== undefined ? { tarballSources } : {}),
        ...(vendoredArchives !== undefined ? { vendoredArchives } : {}),
        projectRoot: root,
        fetchRegistryMetadata,
        concurrency,
        now: (options.now ?? Date.now)(),
      }),
    );

  const manifests = roots.flatMap((installRoot) => installRoot.manifests);
  const refsByRoot = new Map<number, readonly UnparsedTarballRef[]>();
  for (const [index, plan] of plans.entries()) refsByRoot.set(index, plan.tarballRefs);
  const tarballPlan = await planTarballUpgrades({
    projectRoot: root,
    realProjectRoot,
    manifests,
    refsByRoot,
    tarballSources,
    ...(options.githubApiBaseUrl !== undefined
      ? { githubApiBaseUrl: options.githubApiBaseUrl }
      : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  for (const [index, plan] of plans.entries()) {
    const tarballChanges = tarballPlan.changesByRoot.get(index);
    if (tarballChanges !== undefined) plan.changes.push(...tarballChanges);
    const tarballHeld = tarballPlan.heldByRoot.get(index);
    if (tarballHeld !== undefined) plan.held.push(...tarballHeld);
    const installRoot = roots[index];
    if (installRoot !== undefined) {
      plan.skipped.push(
        ...unmanagedEntries({ manifests: installRoot.manifests, changes: plan.changes }),
      );
    }
  }

  const changes = plans.flatMap((plan) => plan.changes).sort(byPosition);
  assertPlanNeverDowngrades(changes);

  const result = {
    root,
    dryRun,
    hasWorkspaces: roots[0]?.hasWorkspaces ?? false,
    installRoots: roots.map(
      (installRoot) => path.relative(root, installRoot.installRoot) || '.',
    ),
    manifestsScanned: manifests.length,
    changes,
    tarballs: tarballPlan.reports,
    pinned: plans.flatMap((plan) => plan.pinned).sort(byPosition),
    skipped: plans.flatMap((plan) => plan.skipped).sort(byPosition),
    held: plans.flatMap((plan) => plan.held).sort(byPosition),
    configNotRead: roots.flatMap((installRoot) => installRoot.registryConfig.unread),
  };
  if (dryRun)
    return {
      ...result,
      status: 'ok',
      manifestsUpdated: [],
      outdatedExempted: [],
      remainingUnpinnedStable: [],
      secondCopies: null,
    };

  /* Verify every downloaded tarball archive against its signed SHA-256 before writing anything. */
  const downloadedTarballs = await downloadVerifiedTarballWrites({
    writes: tarballPlan.writes,
    ...(options.githubApiBaseUrl !== undefined
      ? { githubApiBaseUrl: options.githubApiBaseUrl }
      : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  const biomeSchemaUpdates = await planBiomeSchemaSync({
    projectRoot: root,
    installRoots: roots.map((installRoot) => installRoot.installRoot),
    changes,
  });

  /* All or nothing: a failure after the first write puts every manifest, lockfile and tarball back. */
  const beforeByPath = new Map<string, FileBefore>();
  const snapshotBefore = async (file: string): Promise<void> => {
    if (beforeByPath.has(file)) return;
    beforeByPath.set(file, await fileBefore(file));
  };
  for (const doc of manifests) await snapshotBefore(doc.absolutePath);
  for (const schemaUpdate of biomeSchemaUpdates)
    await snapshotBefore(schemaUpdate.absolutePath);
  for (const installRoot of roots)
    for (const lockfile of LOCKFILES)
      await snapshotBefore(path.join(installRoot.installRoot, lockfile));
  for (const write of tarballPlan.writes) {
    await snapshotBefore(write.targetPath);
    for (const replaced of write.replacedPaths) await snapshotBefore(replaced);
  }
  const before = [...beforeByPath.values()];

  const metadataCache = new Map<string, RegistryPackageMetadata>();
  const outdatedExempted: ExemptedOutdatedRow[] = [];
  const remainingUnpinnedStable: OutdatedPackageRow[] = [];
  const secondCopies: InstallRootSecondCopy[] = [];
  let manifestsUpdated: string[];
  try {
    for (const write of tarballPlan.writes) {
      const bytes = downloadedTarballs.get(write.targetPath);
      if (bytes === undefined) continue;
      await mkdir(path.dirname(write.targetPath), { recursive: true });
      await writeFileAtomic(write.targetPath, bytes, { mode: 0o644 });
    }
    manifestsUpdated = await writeManifests(manifests, changes);
    await writeBiomeSchemaUpdates(biomeSchemaUpdates);
    for (const [index, installRoot] of roots.entries()) {
      const plan = plans[index];
      if (plan === undefined) continue;
      const evaluated = await installAndVerify({
        root: installRoot,
        plan,
        runCommand,
        pins,
        fetchRegistryMetadata,
        metadataCache,
      });
      outdatedExempted.push(...evaluated.exempted);
      remainingUnpinnedStable.push(...evaluated.remainingUnpinnedStable);
      const locked = await readLockedVersions(installRoot.installRoot);
      const relativeRoot = path.relative(root, installRoot.installRoot) || '.';
      for (const copy of locked.secondCopies())
        secondCopies.push({ installRoot: relativeRoot, ...copy });
    }
    for (const write of tarballPlan.writes) {
      for (const replaced of write.replacedPaths) {
        await rm(replaced, { force: true });
      }
    }
  } catch (cause) {
    const outcome = await restoreChangedFiles(before);
    if (outcome.failed.length > 0) throw new DepsUpgradeRestoreFailed(outcome, cause);
    throw new DepsUpgradeRolledBack(outcome.restored, cause);
  }
  return {
    ...result,
    status: remainingUnpinnedStable.length === 0 ? 'ok' : 'outdated-remaining',
    manifestsUpdated,
    outdatedExempted,
    remainingUnpinnedStable,
    secondCopies,
  };
}
