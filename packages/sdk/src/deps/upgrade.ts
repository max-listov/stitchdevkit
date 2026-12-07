import { stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { parsePassport } from '../../quality/src/passport.ts';
import { validatePassportDependencyPins } from '../../quality/src/passport-dependencies.ts';
import type { DependencyPin } from '../../quality/src/passport-rules-schema.ts';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import {
  ambientEnvironmentWithoutInspector,
  type CommandOutcome,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../command.ts';
import {
  type ExemptedOutdatedRow,
  evaluateOutdatedRows,
  type OutdatedPackageRow,
  parseBunOutdatedStdout,
} from './outdated-check.ts';
import {
  fetchNpmRegistryMetadata,
  type RegistryMetadataFetcher,
  type RegistryPackageMetadata,
  readNpmrcRegistryConfig,
  registryUrlForPackage,
  resolveLatestStableVersion,
} from './stable-registry.ts';
import {
  discoverProjectManifests,
  formatUpgradedSpec,
  lookupDependencyPin,
  type ManifestDocument,
  type PinnedDependencyReport,
  type PlannedDependencyChange,
  parseUpgradeableSemverPrefix,
  readUpgradeableSection,
  renderUpdatedManifest,
  type SemverRangePrefix,
  type SkippedDependencyReport,
  skippedSpecProtocol,
  UPGRADEABLE_SECTIONS,
  type UpgradeableDependencySection,
} from './upgrade-plan.ts';

const MAX_PASSPORT_BYTES = 1_048_576;
const DEFAULT_REGISTRY_CONCURRENCY = 8;
const COMMAND_TIMEOUT_MS = 300_000;
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;

export type DepsCommandRunner = (input: {
  readonly argv: readonly [executable: string, ...args: string[]];
  readonly cwd: string;
}) => Promise<CommandOutcome>;

export interface UpgradeDependenciesOptions {
  readonly cwd: string;
  readonly dryRun?: boolean;
  readonly fetchRegistryMetadata?: RegistryMetadataFetcher;
  readonly runCommand?: DepsCommandRunner;
  readonly registryUrl?: string;
  readonly concurrency?: number;
}

export interface UpgradeDependenciesResult {
  readonly status: 'ok' | 'outdated-remaining';
  readonly root: string;
  readonly dryRun: boolean;
  readonly hasWorkspaces: boolean;
  readonly manifestsScanned: number;
  readonly manifestsUpdated: string[];
  readonly changes: PlannedDependencyChange[];
  readonly pinned: PinnedDependencyReport[];
  readonly skipped: SkippedDependencyReport[];
  readonly outdatedExempted: ExemptedOutdatedRow[];
  readonly remainingUnpinnedStable: OutdatedPackageRow[];
}

function resolveBunExecutable(): string {
  const base = path.basename(process.execPath);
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

async function loadValidatedPassportPins(
  root: string,
): Promise<Readonly<Record<string, DependencyPin>> | undefined> {
  const passportText = await readBoundedRegularFileOrNull(
    path.join(root, PASSPORT_FILE),
    MAX_PASSPORT_BYTES,
  );
  if (passportText === null) return undefined;
  const passport = parsePassport({ text: passportText, root });
  const violations = await validatePassportDependencyPins(root, passport.rules);
  if (violations.length > 0) {
    throw new Error(
      `${PASSPORT_FILE} rules.dependencies.pin validation failed: ${violations
        .map((violation) => violation.message)
        .join('; ')}`,
    );
  }
  return passport.rules?.dependencies?.pin;
}

interface UpgradeCandidate {
  readonly doc: ManifestDocument;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly currentSpec: string;
  readonly prefix: SemverRangePrefix;
}

async function fetchMetadataInBatches(input: {
  readonly packageNames: readonly string[];
  readonly concurrency: number;
  readonly fetchRegistryMetadata: RegistryMetadataFetcher;
  readonly resolveRegistryUrl: (packageName: string) => string;
}): Promise<{
  readonly metadataCache: Map<string, RegistryPackageMetadata>;
  readonly latestStableVersions: Map<string, string>;
}> {
  const metadataCache = new Map<string, RegistryPackageMetadata>();
  const latestStableVersions = new Map<string, string>();
  const concurrency = Math.max(1, Math.min(input.concurrency, input.packageNames.length));
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const packageName = input.packageNames[index];
      if (packageName === undefined) return;
      const metadata = await input.fetchRegistryMetadata(packageName, {
        registryUrl: input.resolveRegistryUrl(packageName),
      });
      const stableVersion = resolveLatestStableVersion(packageName, metadata);
      metadataCache.set(packageName, metadata);
      latestStableVersions.set(packageName, stableVersion);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { metadataCache, latestStableVersions };
}

/**
 * Upgrade dependencies in root and workspace manifests to their latest stable non-deprecated
 * npm versions while honoring `.passport.json` `rules.dependencies.pin`, skipping non-SemVer
 * specs and `peerDependencies`, running `bun install`, and verifying `bun outdated` stdout.
 */
export async function upgradeDependencies(
  options: UpgradeDependenciesOptions,
): Promise<UpgradeDependenciesResult> {
  const root = path.resolve(options.cwd);
  const dryRun = options.dryRun === true;
  const fetchRegistryMetadata = options.fetchRegistryMetadata ?? fetchNpmRegistryMetadata;
  const runCommand = options.runCommand ?? runDepsSubprocess;
  const concurrency = options.concurrency ?? DEFAULT_REGISTRY_CONCURRENCY;

  const pins = await loadValidatedPassportPins(root);
  const { manifests, hasWorkspaces } = await discoverProjectManifests(root);
  const registryConfig = await readNpmrcRegistryConfig(root, options.registryUrl);

  const changes: PlannedDependencyChange[] = [];
  const pinned: PinnedDependencyReport[] = [];
  const skipped: SkippedDependencyReport[] = [];
  const candidates: UpgradeCandidate[] = [];
  const uniquePackages = new Set<string>();
  const updatesByManifest = new Map<
    string,
    Array<{
      readonly section: UpgradeableDependencySection;
      readonly packageName: string;
      readonly to: string;
    }>
  >();

  const recordUpdate = (doc: ManifestDocument, change: PlannedDependencyChange): void => {
    changes.push(change);
    const list = updatesByManifest.get(doc.absolutePath) ?? [];
    list.push({
      section: change.section,
      packageName: change.packageName,
      to: change.to,
    });
    updatesByManifest.set(doc.absolutePath, list);
  };

  for (const doc of manifests) {
    for (const section of UPGRADEABLE_SECTIONS) {
      const entries = readUpgradeableSection(doc, section);
      if (entries === null) continue;
      for (const [packageName, currentSpec] of Object.entries(entries)) {
        const protocol = skippedSpecProtocol(currentSpec);
        if (protocol !== null) {
          skipped.push({
            relativeManifestPath: doc.relativePath,
            section,
            packageName,
            spec: currentSpec,
            reason: `skipped ${protocol} spec`,
          });
          continue;
        }
        const pinMatch = lookupDependencyPin(pins, doc.workspaceRelDir, packageName);
        if (pinMatch !== null) {
          const changed = currentSpec !== pinMatch.pin.range;
          pinned.push({
            relativeManifestPath: doc.relativePath,
            workspaceRelDir: doc.workspaceRelDir,
            section,
            packageName,
            currentSpec,
            pinnedRange: pinMatch.pin.range,
            pinKey: pinMatch.key,
            reason: pinMatch.pin.reason,
            changed,
          });
          if (changed) {
            recordUpdate(doc, {
              relativeManifestPath: doc.relativePath,
              workspaceRelDir: doc.workspaceRelDir,
              section,
              packageName,
              from: currentSpec,
              to: pinMatch.pin.range,
              kind: 'pinned',
              reason: pinMatch.pin.reason,
            });
          }
          continue;
        }
        const prefix = parseUpgradeableSemverPrefix(currentSpec);
        if (prefix === null) {
          skipped.push({
            relativeManifestPath: doc.relativePath,
            section,
            packageName,
            spec: currentSpec,
            reason: 'non-simple range or tag',
          });
          continue;
        }
        candidates.push({ doc, section, packageName, currentSpec, prefix });
        uniquePackages.add(packageName);
      }
    }
  }

  const { metadataCache, latestStableVersions } = await fetchMetadataInBatches({
    packageNames: [...uniquePackages].sort(),
    concurrency,
    fetchRegistryMetadata,
    resolveRegistryUrl: (packageName) =>
      registryUrlForPackage(packageName, registryConfig),
  });

  for (const candidate of candidates) {
    const latestStable = latestStableVersions.get(candidate.packageName);
    if (latestStable === undefined) {
      throw new Error(`Missing resolved stable version for ${candidate.packageName}`);
    }
    const targetSpec = formatUpgradedSpec(
      candidate.packageName,
      candidate.prefix,
      latestStable,
    );
    if (targetSpec === candidate.currentSpec) continue;
    recordUpdate(candidate.doc, {
      relativeManifestPath: candidate.doc.relativePath,
      workspaceRelDir: candidate.doc.workspaceRelDir,
      section: candidate.section,
      packageName: candidate.packageName,
      from: candidate.currentSpec,
      to: targetSpec,
      kind: 'upgraded',
    });
  }

  const manifestsUpdated: string[] = [];
  if (!dryRun) {
    for (const doc of manifests) {
      const updates = updatesByManifest.get(doc.absolutePath);
      if (updates === undefined || updates.length === 0) continue;
      const nextText = renderUpdatedManifest(doc, updates);
      const existingMode = (await stat(doc.absolutePath)).mode & 0o777;
      await writeFileAtomic(doc.absolutePath, nextText, {
        mode: existingMode || 0o644,
      });
      manifestsUpdated.push(doc.relativePath);
    }

    const bunExecutable = resolveBunExecutable();
    const installOutcome = await runCommand({
      argv: [bunExecutable, 'install'],
      cwd: root,
    });
    requireExitZero(installOutcome, 'bun install');

    const outdatedArgv: readonly [string, ...string[]] = hasWorkspaces
      ? [bunExecutable, 'outdated', '-r']
      : [bunExecutable, 'outdated'];
    const outdatedOutcome = await runCommand({
      argv: outdatedArgv,
      cwd: root,
    });
    requireExitZero(outdatedOutcome, hasWorkspaces ? 'bun outdated -r' : 'bun outdated');

    const outdatedStdout = commandText(outdatedOutcome, 'stdout', { trim: false });
    const parsedRows = parseBunOutdatedStdout(outdatedStdout);
    const evaluated = await evaluateOutdatedRows({
      rows: parsedRows,
      pins,
      manifests,
      metadataCache,
      fetchRegistryMetadata,
      registryConfig,
    });

    return {
      status:
        evaluated.remainingUnpinnedStable.length === 0 ? 'ok' : 'outdated-remaining',
      root,
      dryRun,
      hasWorkspaces,
      manifestsScanned: manifests.length,
      manifestsUpdated,
      changes,
      pinned,
      skipped,
      outdatedExempted: evaluated.exempted,
      remainingUnpinnedStable: evaluated.remainingUnpinnedStable,
    };
  }

  return {
    status: 'ok',
    root,
    dryRun,
    hasWorkspaces,
    manifestsScanned: manifests.length,
    manifestsUpdated,
    changes,
    pinned,
    skipped,
    outdatedExempted: [],
    remainingUnpinnedStable: [],
  };
}
