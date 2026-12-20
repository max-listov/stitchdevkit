import type { HostAppRow } from '../host-apps/contract.ts';
import { adHocRoleId } from '../host-apps/discovered-unit.ts';

/**
 * Whether a row belongs to a locally managed stand or ad-hoc process whose group identity on a
 * single node is its project rather than its individual stand or process alias.
 */
function isProjectGroupedLocalRow(row: HostAppRow): boolean {
  return row.management !== 'release';
}

/**
 * Canonical group key for a row under `groupBy` (`'alias'` single-node or `'project'` overlay).
 * Shared by tree construction and footer group counts so both always agree.
 */
export function appsRowGroupId(
  row: HostAppRow,
  groupBy: 'alias' | 'project' = 'alias',
): string {
  return groupBy === 'project' || isProjectGroupedLocalRow(row)
    ? row.identity.projectId
    : row.alias;
}

/** Whether `row` is an ad-hoc process managed by `devkit process`. */
export function isAdHocRow(row: HostAppRow): boolean {
  return row.management === 'ad-hoc';
}

/**
 * Whether a standalone ad-hoc row collapses `alias/process` to `alias`: true whenever the process
 * name matches the alias, its normalized role slug, or the legacy `'process'` placeholder.
 */
export function isCollapsedAdHocRow(row: HostAppRow): boolean {
  if (row.management !== 'ad-hoc') return false;
  return (
    row.process === row.alias ||
    row.process === adHocRoleId(row.alias) ||
    row.process === 'process'
  );
}

function shortenAdHocAlias(alias: string, parentAlias: string | null): string {
  if (!parentAlias) return alias;
  for (const separator of ['-', '_', '.']) {
    const prefix = `${parentAlias}${separator}`;
    if (alias.startsWith(prefix) && alias.length > prefix.length) {
      return alias.slice(prefix.length);
    }
  }
  return alias;
}

/**
 * Display label for a single row nested inside a group: declared roles keep `row.process`, while
 * ad-hoc rows show their distinct process alias (trimming a redundant `<group>-` prefix).
 */
export function appsGroupChildLabel(
  row: HostAppRow,
  parentAlias: string | null = null,
): string {
  if (isAdHocRow(row)) {
    return shortenAdHocAlias(row.alias, parentAlias);
  }
  return row.process;
}

/**
 * Collision-safe child display labels for every row in a group: strips a redundant `<group>-`
 * prefix from ad-hoc aliases only when every sibling keeps a distinct label.
 */
export function appsGroupChildLabels(
  rows: readonly HostAppRow[],
  parentAlias: string | null,
): ReadonlyMap<string, string> {
  const candidates = rows.map((row) => {
    const adHoc = isAdHocRow(row);
    const raw = adHoc ? row.alias : row.process;
    const preferred = adHoc ? shortenAdHocAlias(row.alias, parentAlias) : raw;
    return { selector: row.selector, raw, preferred };
  });
  const counts = new Map<string, number>();
  for (const item of candidates) {
    counts.set(item.preferred, (counts.get(item.preferred) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const item of candidates) {
    labels.set(
      item.selector,
      (counts.get(item.preferred) ?? 0) > 1 ? item.raw : item.preferred,
    );
  }
  return labels;
}
