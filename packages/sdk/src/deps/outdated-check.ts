import type { DependencyPin } from '../../quality/src/passport-rules-schema.ts';
import type { RegistryEndpoint } from './registry-config.ts';
import {
  isDeprecatedVersion,
  isStableSemanticVersion,
  type RegistryMetadataFetcher,
  type RegistryPackageMetadata,
} from './stable-registry.ts';
import { lookupDependencyPin, type ManifestDocument } from './upgrade-plan.ts';

export type OutdatedDependencySection = 'dependencies' | 'dev' | 'optional' | 'peer';

export interface OutdatedPackageRow {
  /** The dependency's name in the manifest: the alias of an `npm:` alias. */
  readonly packageName: string;
  /** The package the registry knows: the aliased one for `alias@npm:name`, else `packageName`. */
  readonly registryName: string;
  /** Why `devkit-deps` did not rewrite this dependency, when it left it as written. */
  readonly note?: string;
  readonly section: OutdatedDependencySection;
  readonly current: string;
  readonly update: string;
  readonly latest: string;
  /**
   * `bun outdated` marked `latest` with `*`: under `install.minimumReleaseAge` it is the newest
   * version Bun takes, not the newest the registry has. The mark is not part of the version.
   */
  readonly latestHeldByReleaseAge: boolean;
  readonly workspace: string | null;
}

export interface ExemptedOutdatedRow {
  readonly row: OutdatedPackageRow;
  readonly reason: string;
}

export interface OutdatedEvaluation {
  readonly remainingUnpinnedStable: OutdatedPackageRow[];
  readonly exempted: ExemptedOutdatedRow[];
}

/** Remove ANSI CSI escape sequences without control-character regex literals. */
function stripAnsi(text: string): string {
  let result = '';
  let index = 0;
  while (index < text.length) {
    if (text.charCodeAt(index) === 0x1b && text.charCodeAt(index + 1) === 0x5b) {
      index += 2;
      while (index < text.length) {
        const code = text.charCodeAt(index);
        index += 1;
        if (code >= 0x40 && code <= 0x7e) break;
      }
      continue;
    }
    result += text[index] ?? '';
    index += 1;
  }
  return result;
}

/** `alias@npm:name` is how `bun outdated` names an aliased dependency. */
function splitAlias(cell: string): { packageName: string; registryName: string } {
  const alias = /^(@?[^@]+)@npm:(.+)$/u.exec(cell);
  return alias?.[1] !== undefined && alias[2] !== undefined
    ? { packageName: alias[1], registryName: alias[2] }
    : { packageName: cell, registryName: cell };
}

function parsePackageCell(raw: string): {
  readonly packageName: string;
  readonly registryName: string;
  readonly section: OutdatedDependencySection;
} {
  const match = /^(.+?)\s+\((dev|optional|peer)\)$/u.exec(raw);
  const suffix = match?.[2];
  const section: OutdatedDependencySection =
    suffix === 'dev' || suffix === 'optional' || suffix === 'peer'
      ? suffix
      : 'dependencies';
  return { ...splitAlias((match?.[1] ?? raw).trim()), section };
}

/** A version cell and whether `bun outdated` marked it `*`: held back by the minimum release age. */
function versionCell(cell: string): { readonly version: string; readonly held: boolean } {
  const marked = /^(.*?)\s*\*$/u.exec(cell);
  return marked?.[1] === undefined
    ? { version: cell, held: false }
    : { version: marked[1], held: true };
}

function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  let delimiter: string | null = null;
  if (trimmed.startsWith('│') && trimmed.endsWith('│')) delimiter = '│';
  else if (trimmed.startsWith('|') && trimmed.endsWith('|')) delimiter = '|';
  if (delimiter === null) return null;
  const inner = trimmed.slice(1, -1);
  return inner.split(delimiter).map((cell) => cell.trim());
}

/**
 * Parse `bun outdated` (4-column single-package) or `bun outdated -r` (5-column workspace)
 * table rows from stdout only.
 */
export function parseBunOutdatedStdout(stdout: string): OutdatedPackageRow[] {
  const clean = stripAnsi(stdout);
  const rows: OutdatedPackageRow[] = [];
  for (const line of clean.split(/\r?\n/u)) {
    const cells = splitTableCells(line);
    if (cells === null) continue;
    if (cells.length !== 4 && cells.length !== 5) continue;
    const [rawPackage, current, updateCell, latestCell, workspaceCell] = cells;
    if (
      rawPackage === undefined ||
      current === undefined ||
      updateCell === undefined ||
      latestCell === undefined
    ) {
      continue;
    }
    if (rawPackage === 'Package' && current === 'Current') continue;
    if (/^[-─]+$/u.test(rawPackage) || rawPackage.length === 0) continue;
    const { packageName, registryName, section } = parsePackageCell(rawPackage);
    const workspace =
      workspaceCell !== undefined && workspaceCell.length > 0 ? workspaceCell : null;
    const latest = versionCell(latestCell);
    rows.push({
      packageName,
      registryName,
      section,
      current,
      update: versionCell(updateCell).version,
      latest: latest.version,
      latestHeldByReleaseAge: latest.held,
      workspace,
    });
  }
  return rows;
}

function buildWorkspaceLookup(
  manifests: readonly ManifestDocument[],
): Map<string, Array<string | null>> {
  const lookup = new Map<string, Array<string | null>>();
  const add = (label: string, relDir: string | null) => {
    const existing = lookup.get(label) ?? [];
    if (!existing.includes(relDir)) existing.push(relDir);
    lookup.set(label, existing);
  };
  for (const manifest of manifests) {
    if (manifest.workspaceRelDir === null) {
      add('.', null);
    } else {
      add(manifest.workspaceRelDir, manifest.workspaceRelDir);
    }
    if (manifest.packageName !== null) {
      add(manifest.packageName, manifest.workspaceRelDir);
    }
  }
  return lookup;
}

function resolveRowPin(
  row: OutdatedPackageRow,
  pins: Readonly<Record<string, DependencyPin>> | undefined,
  workspaceLookup: ReadonlyMap<string, ReadonlyArray<string | null>>,
): { readonly key: string; readonly pin: DependencyPin } | null {
  if (pins === undefined) return null;
  if (row.workspace === null) {
    return lookupDependencyPin(pins, null, row.packageName);
  }
  const relDirs = workspaceLookup.get(row.workspace);
  if (relDirs === undefined || relDirs.length === 0) {
    return lookupDependencyPin(pins, row.workspace, row.packageName);
  }
  let matched: { readonly key: string; readonly pin: DependencyPin } | null = null;
  for (const relDir of relDirs) {
    const current = lookupDependencyPin(pins, relDir, row.packageName);
    if (current === null) return null;
    matched = current;
  }
  return matched;
}

/**
 * Classify `bun outdated` stdout rows into exempted rows (peer dependencies, declared pins, a
 * latest held by the minimum release age that is not above the current version, prerelease latest,
 * or deprecated latest verified via registry metadata) versus remaining unpinned stable updates
 * that fail the check. Under `install.minimumReleaseAge` Bun lists every quarantined dependency,
 * with `*` on the newest version it takes; one above the current version is still an update.
 */
export async function evaluateOutdatedRows(input: {
  readonly rows: readonly OutdatedPackageRow[];
  readonly pins: Readonly<Record<string, DependencyPin>> | undefined;
  readonly manifests: readonly ManifestDocument[];
  readonly metadataCache: Map<string, RegistryPackageMetadata>;
  readonly fetchRegistryMetadata: RegistryMetadataFetcher;
  readonly registryFor: (registryName: string) => RegistryEndpoint;
  /** Why the plan left a dependency as written, by its manifest name. */
  readonly skippedReasons?: ReadonlyMap<string, string>;
  /**
   * Why the plan held a dependency where it is, by its manifest name: a version `bun install`
   * would not take (too fresh, overridden) is not one this run failed to apply.
   */
  readonly heldReasons?: ReadonlyMap<string, string>;
}): Promise<OutdatedEvaluation> {
  const workspaceLookup = buildWorkspaceLookup(input.manifests);
  const remainingUnpinnedStable: OutdatedPackageRow[] = [];
  const exempted: ExemptedOutdatedRow[] = [];
  const refreshedPackages = new Set<string>();

  for (const row of input.rows) {
    if (row.section === 'peer') {
      exempted.push({
        row,
        reason: 'peerDependencies are compatibility ranges and are not upgraded',
      });
      continue;
    }
    const heldReason = input.heldReasons?.get(row.packageName);
    if (heldReason !== undefined) {
      exempted.push({ row, reason: `held by the plan: ${heldReason}` });
      continue;
    }
    const pinMatch = resolveRowPin(row, input.pins, workspaceLookup);
    if (pinMatch !== null) {
      exempted.push({
        row,
        reason: `pinned by ${pinMatch.key} (${pinMatch.pin.range}): ${pinMatch.pin.reason}`,
      });
      continue;
    }
    if (
      row.latestHeldByReleaseAge &&
      isStableSemanticVersion(row.current) &&
      isStableSemanticVersion(row.latest) &&
      Bun.semver.order(row.latest, row.current) <= 0
    ) {
      exempted.push({
        row,
        reason: `bun install takes nothing above ${row.current} under install.minimumReleaseAge: ${row.latest} is the newest version it takes, and newer ones are too fresh`,
      });
      continue;
    }
    if (!isStableSemanticVersion(row.latest)) {
      exempted.push({
        row,
        reason: `latest ${row.latest} is not a stable SemVer release`,
      });
      continue;
    }
    let metadata = input.metadataCache.get(row.registryName);
    if (
      metadata === undefined ||
      (!refreshedPackages.has(row.registryName) &&
        (metadata.versions === undefined ||
          !Object.hasOwn(metadata.versions, row.latest)))
    ) {
      const endpoint = input.registryFor(row.registryName);
      metadata = await input.fetchRegistryMetadata(row.registryName, {
        registryUrl: endpoint.url,
        authorization: endpoint.authorization,
      });
      input.metadataCache.set(row.registryName, metadata);
      refreshedPackages.add(row.registryName);
    }
    if (isDeprecatedVersion(metadata, row.latest)) {
      exempted.push({
        row,
        reason: `latest ${row.latest} is deprecated in registry metadata`,
      });
      continue;
    }
    const note = input.skippedReasons?.get(row.packageName);
    remainingUnpinnedStable.push(note === undefined ? row : { ...row, note });
  }

  return { remainingUnpinnedStable, exempted };
}
