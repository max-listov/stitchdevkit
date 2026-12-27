import { lstat, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { isGitSha } from '../../../src/wire-primitives.ts';

export interface FirstHostRuntimeLayoutAudit {
  readonly issues: readonly string[];
}

/**
 * Inspect an existing `<runtimeRoot>` before the first DevKit deploy for legacy layout entries
 * that would break lineage reading or `prepare` (`release-inventory-boundary-mismatch`):
 * - `<runtimeRoot>/current` pointing outside `releases/<40-char-sha>` or to a directory without `.release.json`;
 * - `<runtimeRoot>/releases/` containing non-40-char entries, non-directories, or directories without `.release.json`.
 */
export async function auditFirstHostRuntimeLayout(
  runtimeRoot: string,
): Promise<FirstHostRuntimeLayoutAudit> {
  const resolvedRoot = path.resolve(runtimeRoot);
  const releasesRoot = path.join(resolvedRoot, 'releases');
  const currentLink = path.join(resolvedRoot, 'current');
  const issues: string[] = [];

  const currentStat = await orNullWhenAbsent(() => lstat(currentLink));
  if (currentStat !== null) {
    if (!currentStat.isSymbolicLink()) {
      issues.push(
        `legacy-current-release-link: ${currentLink} exists and is not a symlink`,
      );
    } else {
      const linkTarget = await readlink(currentLink);
      const resolvedTarget = path.resolve(resolvedRoot, linkTarget);
      const targetName = path.basename(resolvedTarget);
      if (path.dirname(resolvedTarget) !== releasesRoot || !isGitSha(targetName)) {
        issues.push(
          `legacy-current-release-link: ${currentLink} points to legacy non-DevKit release "${linkTarget}" (expected releases/<40-char-sha>)`,
        );
      } else {
        const manifest = await orNullWhenAbsent(() =>
          lstat(path.join(resolvedTarget, '.release.json')),
        );
        if (!manifest?.isFile()) {
          issues.push(
            `legacy-current-release-link: ${currentLink} points to releases/${targetName} which has no DevKit .release.json metadata`,
          );
        }
      }
    }
  }

  const releasesStat = await orNullWhenAbsent(() => lstat(releasesRoot));
  if (releasesStat !== null) {
    if (releasesStat.isSymbolicLink() || !releasesStat.isDirectory()) {
      issues.push(
        `legacy-releases-layout: ${releasesRoot} exists and is not a non-symlink directory`,
      );
    } else {
      const entries = (await readdir(releasesRoot, { withFileTypes: true })).sort(
        (left, right) => left.name.localeCompare(right.name),
      );
      const foreignEntries: string[] = [];
      const missingManifestEntries: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !isGitSha(entry.name)) {
          foreignEntries.push(entry.name);
          continue;
        }
        const manifest = await orNullWhenAbsent(() =>
          lstat(path.join(releasesRoot, entry.name, '.release.json')),
        );
        if (!manifest?.isFile()) {
          missingManifestEntries.push(entry.name);
        }
      }
      if (foreignEntries.length > 0) {
        issues.push(
          `legacy-releases-layout: ${releasesRoot} contains non-DevKit entr${foreignEntries.length === 1 ? 'y' : 'ies'} (${foreignEntries.join(', ')}); DevKit expects 40-character lowercase Git SHA directories with .release.json`,
        );
      }
      if (missingManifestEntries.length > 0) {
        issues.push(
          `legacy-releases-layout: ${releasesRoot} contains release director${missingManifestEntries.length === 1 ? 'y' : 'ies'} without DevKit .release.json metadata (${missingManifestEntries.join(', ')})`,
        );
      }
    }
  }

  return { issues };
}

export function formatLegacyRuntimeLayoutConflict(
  runtimeRoot: string,
  issues: readonly string[],
): { detail: string; remediation: string } {
  const resolvedRoot = path.resolve(runtimeRoot);
  return {
    detail: issues.join('; '),
    remediation: `Archive or remove the legacy current symlink and non-DevKit entries under ${path.join(resolvedRoot, 'releases')} before running the first DevKit deploy`,
  };
}
