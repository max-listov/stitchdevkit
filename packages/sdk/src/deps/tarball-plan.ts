import path from 'node:path';
import type { SignedTarballDependency } from '../../quality/src/passport-rules-schema.ts';
import { compareSemanticVersions } from '../semantic-version.ts';
import {
  downloadVerifiedTarballArchive,
  fetchSignedTarballReleaseHead,
  type SignedTarballReleaseHeadResult,
  type VerifiedTarballReleaseHead,
} from './signed-tarball-release.ts';
import {
  assertSafeTarballTarget,
  DepsTarballRefusal,
  type ParsedTarballSpec,
  parseAndValidateTarballSpec,
  renderTarballAssetName,
  resolveTarballPublicKeyPem,
} from './tarball-spec.ts';
import {
  type HeldDependencyReport,
  type ManifestDocument,
  type PlannedDependencyChange,
  UPGRADEABLE_SECTIONS,
  type UpgradeableDependencySection,
} from './upgrade-plan.ts';

/** A `file:` dependency encountered in a manifest whose package is declared in `rules.dependencies.tarballs`. */
export interface UnparsedTarballRef {
  readonly doc: ManifestDocument;
  readonly section: UpgradeableDependencySection;
  readonly packageName: string;
  readonly currentSpec: string;
  readonly overriddenBy: string | null;
}

/** Summary of one signed tarball package updated (or planned in `--dry-run`). */
export interface TarballArchiveUpdateReport {
  readonly packageName: string;
  readonly repository: string;
  readonly tagName: string;
  readonly version: string;
  readonly assetName: string;
  readonly sha256: string;
  /** Project-relative paths of target archives written (or planned in `--dry-run`). */
  readonly archivePaths: readonly string[];
  /** Project-relative paths of superseded archives removed after install (or planned in `--dry-run`). */
  readonly replacedArchivePaths: readonly string[];
}

/** One verified archive file to write atomically and its superseded archive paths to remove after install. */
export interface PlannedTarballWrite {
  readonly packageName: string;
  readonly head: VerifiedTarballReleaseHead;
  readonly targetPath: string;
  readonly replacedPaths: readonly string[];
}

export interface PlannedTarballUpgrades {
  readonly changesByRoot: ReadonlyMap<number, PlannedDependencyChange[]>;
  readonly heldByRoot: ReadonlyMap<number, HeldDependencyReport[]>;
  readonly writes: readonly PlannedTarballWrite[];
  readonly reports: TarballArchiveUpdateReport[];
}

function relativePosix(projectRoot: string, absolutePath: string): string {
  return path.relative(projectRoot, absolutePath).replaceAll('\\', '/');
}

/** Collect all absolute `file:` paths still referenced by any manifest section after planned rewrites. */
function stillReferencedFilePaths(
  manifests: readonly ManifestDocument[],
  plannedChanges: readonly PlannedDependencyChange[],
): Set<string> {
  const rewrites = new Map<string, string>();
  for (const change of plannedChanges) {
    rewrites.set(
      `${change.relativeManifestPath}\0${change.section}\0${change.packageName}`,
      change.to,
    );
  }
  const referenced = new Set<string>();
  const recordSpec = (manifestPath: string, value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed.startsWith('file:')) return;
    const raw = trimmed.slice('file:'.length);
    if (raw.length === 0 || path.isAbsolute(raw)) return;
    referenced.add(path.resolve(path.dirname(manifestPath), raw));
  };
  const allSections: readonly string[] = [
    ...UPGRADEABLE_SECTIONS,
    'peerDependencies',
    'overrides',
    'resolutions',
  ];
  for (const doc of manifests) {
    for (const section of allSections) {
      const rawSection = doc.data[section];
      if (
        typeof rawSection !== 'object' ||
        rawSection === null ||
        Array.isArray(rawSection)
      )
        continue;
      for (const [pkg, spec] of Object.entries(rawSection)) {
        const next = rewrites.get(`${doc.relativePath}\0${section}\0${pkg}`);
        recordSpec(doc.absolutePath, next ?? spec);
      }
    }
  }
  return referenced;
}

/**
 * Validate every declared `file:` tarball reference, fetch and Ed25519-verify each package's
 * latest stable GitHub Release head once, enforce anti-downgrade, and build the tarball file plan.
 */
export async function planTarballUpgrades(input: {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly manifests: readonly ManifestDocument[];
  readonly refsByRoot: ReadonlyMap<number, readonly UnparsedTarballRef[]>;
  readonly tarballSources: Readonly<Record<string, SignedTarballDependency>> | undefined;
  readonly githubApiBaseUrl?: string;
  readonly bearerToken?: string;
  readonly signal?: AbortSignal;
}): Promise<PlannedTarballUpgrades> {
  const changesByRoot = new Map<number, PlannedDependencyChange[]>();
  const heldByRoot = new Map<number, HeldDependencyReport[]>();
  const sources = input.tarballSources;
  if (sources === undefined) {
    return { changesByRoot, heldByRoot, writes: [], reports: [] };
  }

  /* Parse and path-validate every reference before making any network request. */
  const parsedRefs: Array<{
    readonly rootIndex: number;
    readonly ref: UnparsedTarballRef;
    readonly source: SignedTarballDependency;
    readonly parsed: ParsedTarballSpec;
  }> = [];
  for (const [rootIndex, refs] of input.refsByRoot) {
    for (const ref of refs) {
      const source = sources[ref.packageName];
      if (source === undefined) continue;
      const parsed = await parseAndValidateTarballSpec({
        projectRoot: input.projectRoot,
        realProjectRoot: input.realProjectRoot,
        doc: ref.doc,
        packageName: ref.packageName,
        spec: ref.currentSpec,
        source,
      });
      parsedRefs.push({ rootIndex, ref, source, parsed });
    }
  }
  if (parsedRefs.length === 0) {
    return { changesByRoot, heldByRoot, writes: [], reports: [] };
  }

  /* Resolve public keys and query each package's signed GitHub Release head once. */
  const headByPackage = new Map<string, SignedTarballReleaseHeadResult>();
  const activePackages = [
    ...new Set(
      parsedRefs
        .filter((item) => item.ref.overriddenBy === null)
        .map((item) => item.ref.packageName),
    ),
  ].sort();
  for (const packageName of activePackages) {
    const source = sources[packageName];
    if (source === undefined) continue;
    const publicKeyPem = await resolveTarballPublicKeyPem({
      projectRoot: input.projectRoot,
      realProjectRoot: input.realProjectRoot,
      packageName,
      source,
    });
    const head = await fetchSignedTarballReleaseHead({
      packageName,
      source,
      publicKeyPem,
      ...(input.githubApiBaseUrl !== undefined
        ? { githubApiBaseUrl: input.githubApiBaseUrl }
        : {}),
      ...(input.bearerToken !== undefined ? { bearerToken: input.bearerToken } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    headByPackage.set(packageName, head);
  }

  const pushHeld = (rootIndex: number, report: HeldDependencyReport): void => {
    const list = heldByRoot.get(rootIndex) ?? [];
    list.push(report);
    heldByRoot.set(rootIndex, list);
  };
  const pushChange = (rootIndex: number, change: PlannedDependencyChange): void => {
    const list = changesByRoot.get(rootIndex) ?? [];
    list.push(change);
    changesByRoot.set(rootIndex, list);
  };

  const writesByTarget = new Map<
    string,
    {
      readonly packageName: string;
      readonly head: VerifiedTarballReleaseHead;
      readonly targetPath: string;
      readonly candidateReplaced: Set<string>;
    }
  >();

  for (const { rootIndex, ref, source, parsed } of parsedRefs) {
    const where = {
      relativeManifestPath: ref.doc.relativePath,
      section: ref.section,
      packageName: ref.packageName,
    };
    if (ref.overriddenBy !== null) {
      pushHeld(rootIndex, {
        ...where,
        spec: ref.currentSpec,
        current: parsed.currentVersion,
        reason: `overridden by ${ref.overriddenBy}: bun install takes the override's version, whatever this spec says`,
      });
      continue;
    }
    const result = headByPackage.get(ref.packageName);
    if (result === undefined) continue;
    if (result.kind === 'no-stable-release') {
      pushHeld(rootIndex, {
        ...where,
        spec: ref.currentSpec,
        current: parsed.currentVersion,
        reason: result.reason,
      });
      continue;
    }
    const { release } = result;
    const order = compareSemanticVersions(release.version, parsed.currentVersion);
    if (order < 0) {
      throw new DepsTarballRefusal(
        'deps-tarball-downgrade',
        `${ref.doc.relativePath} [${ref.section}] ${ref.packageName} is at ${parsed.currentVersion}, refusing downgrade to ${release.version} (${release.repository} ${release.tagName})`,
      );
    }
    if (order === 0) continue;

    const newFileName = renderTarballAssetName(source.asset, release.version);
    const to = `${parsed.specPrefix}${newFileName}`;
    const targetPath = path.join(parsed.archiveDir, newFileName);
    await assertSafeTarballTarget({
      projectRoot: input.projectRoot,
      realProjectRoot: input.realProjectRoot,
      targetPath,
      label: `${ref.doc.relativePath} ${ref.packageName} -> ${to}`,
    });
    pushChange(rootIndex, {
      ...where,
      workspaceRelDir: ref.doc.workspaceRelDir,
      from: ref.currentSpec,
      to,
      kind: 'tarball',
      current: parsed.currentVersion,
      target: release.version,
    });
    const existingWrite = writesByTarget.get(targetPath);
    if (existingWrite !== undefined) {
      if (existingWrite.head.assetSha256 !== release.assetSha256) {
        throw new DepsTarballRefusal(
          'deps-tarball-target-conflict',
          `multiple signed tarballs write different archives to ${relativePosix(input.projectRoot, targetPath)} (${existingWrite.packageName} vs ${ref.packageName})`,
        );
      }
      if (parsed.archivePath !== targetPath) {
        existingWrite.candidateReplaced.add(parsed.archivePath);
      }
    } else {
      const candidateReplaced = new Set<string>();
      if (parsed.archivePath !== targetPath) candidateReplaced.add(parsed.archivePath);
      writesByTarget.set(targetPath, {
        packageName: ref.packageName,
        head: release,
        targetPath,
        candidateReplaced,
      });
    }
  }

  const allPlannedTarballChanges = [...changesByRoot.values()].flat();
  const stillReferenced = stillReferencedFilePaths(
    input.manifests,
    allPlannedTarballChanges,
  );
  const writes: PlannedTarballWrite[] = [...writesByTarget.values()]
    .sort((left, right) => left.targetPath.localeCompare(right.targetPath))
    .map((entry) => ({
      packageName: entry.packageName,
      head: entry.head,
      targetPath: entry.targetPath,
      replacedPaths: [...entry.candidateReplaced]
        .filter(
          (oldPath) => oldPath !== entry.targetPath && !stillReferenced.has(oldPath),
        )
        .sort(),
    }));

  const reportByPackage = new Map<
    string,
    {
      readonly head: VerifiedTarballReleaseHead;
      readonly archivePaths: Set<string>;
      readonly replacedArchivePaths: Set<string>;
    }
  >();
  for (const write of writes) {
    let bucket = reportByPackage.get(write.packageName);
    if (bucket === undefined) {
      bucket = {
        head: write.head,
        archivePaths: new Set(),
        replacedArchivePaths: new Set(),
      };
      reportByPackage.set(write.packageName, bucket);
    }
    bucket.archivePaths.add(relativePosix(input.projectRoot, write.targetPath));
    for (const replaced of write.replacedPaths) {
      bucket.replacedArchivePaths.add(relativePosix(input.projectRoot, replaced));
    }
  }

  const reports: TarballArchiveUpdateReport[] = [...reportByPackage.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([packageName, bucket]) => ({
      packageName,
      repository: bucket.head.repository,
      tagName: bucket.head.tagName,
      version: bucket.head.version,
      assetName: bucket.head.assetName,
      sha256: bucket.head.assetSha256,
      archivePaths: [...bucket.archivePaths].sort(),
      replacedArchivePaths: [...bucket.replacedArchivePaths].sort(),
    }));

  return { changesByRoot, heldByRoot, writes, reports };
}

/** Download and SHA-256 verify every planned tarball in memory BEFORE any write touches the working tree. */
export async function downloadVerifiedTarballWrites(input: {
  readonly writes: readonly PlannedTarballWrite[];
  readonly githubApiBaseUrl?: string;
  readonly bearerToken?: string;
  readonly signal?: AbortSignal;
}): Promise<Map<string, Uint8Array>> {
  const bytesByAssetKey = new Map<string, Uint8Array>();
  const bytesByTarget = new Map<string, Uint8Array>();
  for (const write of input.writes) {
    const assetKey = `${write.head.assetUrl.href}\0${write.head.assetSha256}`;
    let bytes = bytesByAssetKey.get(assetKey);
    if (bytes === undefined) {
      bytes = await downloadVerifiedTarballArchive({
        packageName: write.packageName,
        head: write.head,
        ...(input.githubApiBaseUrl !== undefined
          ? { githubApiBaseUrl: input.githubApiBaseUrl }
          : {}),
        ...(input.bearerToken !== undefined ? { bearerToken: input.bearerToken } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      bytesByAssetKey.set(assetKey, bytes);
    }
    bytesByTarget.set(write.targetPath, bytes);
  }
  return bytesByTarget;
}
