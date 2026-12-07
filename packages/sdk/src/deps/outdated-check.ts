import type { DependencyPin } from '../../quality/src/passport-rules-schema.ts';
import {
  isDeprecatedVersion,
  isStableSemanticVersion,
  type RegistryConfig,
  type RegistryMetadataFetcher,
  type RegistryPackageMetadata,
  registryUrlForPackage,
} from './stable-registry.ts';
import { lookupDependencyPin, type ManifestDocument } from './upgrade-plan.ts';

export type OutdatedDependencySection = 'dependencies' | 'dev' | 'optional' | 'peer';

export interface OutdatedPackageRow {
  readonly packageName: string;
  readonly section: OutdatedDependencySection;
  readonly current: string;
  readonly update: string;
  readonly latest: string;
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

function parsePackageCell(raw: string): {
  readonly packageName: string;
  readonly section: OutdatedDependencySection;
} {
  const match = /^(.+?)\s+\((dev|optional|peer)\)$/u.exec(raw);
  if (match === null) {
    return { packageName: raw, section: 'dependencies' };
  }
  const packageName = (match[1] ?? raw).trim();
  const suffix = match[2];
  if (suffix === 'dev' || suffix === 'optional' || suffix === 'peer') {
    return { packageName, section: suffix };
  }
  return { packageName, section: 'dependencies' };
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
    const [rawPackage, current, update, latest, workspaceCell] = cells;
    if (
      rawPackage === undefined ||
      current === undefined ||
      update === undefined ||
      latest === undefined
    ) {
      continue;
    }
    if (rawPackage === 'Package' && current === 'Current') continue;
    if (/^[-─]+$/u.test(rawPackage) || rawPackage.length === 0) continue;
    const { packageName, section } = parsePackageCell(rawPackage);
    const workspace =
      workspaceCell !== undefined && workspaceCell.length > 0 ? workspaceCell : null;
    rows.push({
      packageName,
      section,
      current,
      update,
      latest,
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
 * Classify `bun outdated` stdout rows into exempted rows (peer dependencies, declared pins,
 * prerelease latest, or deprecated latest verified via registry metadata) versus remaining
 * unpinned stable updates that fail the check.
 */
export async function evaluateOutdatedRows(input: {
  readonly rows: readonly OutdatedPackageRow[];
  readonly pins: Readonly<Record<string, DependencyPin>> | undefined;
  readonly manifests: readonly ManifestDocument[];
  readonly metadataCache: Map<string, RegistryPackageMetadata>;
  readonly fetchRegistryMetadata: RegistryMetadataFetcher;
  readonly registryConfig: RegistryConfig;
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
    const pinMatch = resolveRowPin(row, input.pins, workspaceLookup);
    if (pinMatch !== null) {
      exempted.push({
        row,
        reason: `pinned by ${pinMatch.key} (${pinMatch.pin.range}): ${pinMatch.pin.reason}`,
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
    let metadata = input.metadataCache.get(row.packageName);
    if (
      metadata === undefined ||
      (!refreshedPackages.has(row.packageName) &&
        (metadata.versions === undefined ||
          !Object.hasOwn(metadata.versions, row.latest)))
    ) {
      metadata = await input.fetchRegistryMetadata(row.packageName, {
        registryUrl: registryUrlForPackage(row.packageName, input.registryConfig),
      });
      input.metadataCache.set(row.packageName, metadata);
      refreshedPackages.add(row.packageName);
    }
    if (isDeprecatedVersion(metadata, row.latest)) {
      exempted.push({
        row,
        reason: `latest ${row.latest} is deprecated in registry metadata`,
      });
      continue;
    }
    remainingUnpinnedStable.push(row);
  }

  return { remainingUnpinnedStable, exempted };
}
