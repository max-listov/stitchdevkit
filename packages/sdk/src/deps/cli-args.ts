import type { UpgradeDependenciesResult } from './upgrade.ts';
import type { PlannedDependencyChange } from './upgrade-plan.ts';

export const DEPS_USAGE =
  'Usage: devkit deps upgrade [--dry-run] [--json] [--cwd <dir>] [--github-api-base <url>]';

export class DepsCliUsageError extends Error {}

type ParsedDepsCliArgs =
  | { readonly kind: 'help' }
  | {
      readonly kind: 'upgrade';
      readonly cwd: string;
      readonly dryRun: boolean;
      readonly json: boolean;
      readonly githubApiBaseUrl?: string;
    };

/** Parse argv for `devkit deps`. */
export function parseDepsCliArgs(args: readonly string[]): ParsedDepsCliArgs {
  if (args.length === 0) {
    throw new DepsCliUsageError('Missing subcommand');
  }
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help') {
    return { kind: 'help' };
  }
  if (command !== 'upgrade') {
    throw new DepsCliUsageError(`Unknown subcommand: ${command}`);
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    return { kind: 'help' };
  }
  let cwd = '.';
  let dryRun = false;
  let json = false;
  let githubApiBaseUrl: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--cwd') {
      const value = rest[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith('-')) {
        throw new DepsCliUsageError('--cwd requires a directory path');
      }
      cwd = value;
      index += 1;
    } else if (arg?.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length);
      if (value.length === 0) {
        throw new DepsCliUsageError('--cwd requires a directory path');
      }
      cwd = value;
    } else if (arg === '--github-api-base') {
      const value = rest[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith('-')) {
        throw new DepsCliUsageError('--github-api-base requires a URL');
      }
      githubApiBaseUrl = value;
      index += 1;
    } else if (arg?.startsWith('--github-api-base=')) {
      const value = arg.slice('--github-api-base='.length);
      if (value.length === 0) {
        throw new DepsCliUsageError('--github-api-base requires a URL');
      }
      githubApiBaseUrl = value;
    } else {
      throw new DepsCliUsageError(`Unknown argument: ${arg}`);
    }
  }
  return {
    kind: 'upgrade',
    cwd,
    dryRun,
    json,
    ...(githubApiBaseUrl !== undefined ? { githubApiBaseUrl } : {}),
  };
}

/** Format a human-readable summary of `upgradeDependencies`. */
export function formatUpgradeReport(result: UpgradeDependenciesResult): string {
  const lines: string[] = [];
  const mode = result.dryRun ? 'dry-run' : 'upgrade';
  lines.push(
    `devkit deps ${mode}: scanned ${result.manifestsScanned} manifest(s), ${result.changes.length} change(s), ${result.pinned.length} pinned`,
  );
  if (result.installRoots.length > 1)
    lines.push(`  install roots: ${result.installRoots.join(', ')}`);
  const verbs: Readonly<Record<PlannedDependencyChange['kind'], string>> = {
    pinned: 'pin',
    upgraded: 'bump',
    refreshed: 'refresh',
    tarball: 'tarball',
  };
  for (const change of result.changes) {
    const suffix = change.reason ? ` (${change.reason})` : '';
    const versions =
      change.current !== undefined && change.target !== undefined
        ? ` (${change.current} -> ${change.target})`
        : '';
    lines.push(
      `  ${verbs[change.kind]} ${change.relativeManifestPath} [${change.section}] ${change.packageName}: ${change.from} -> ${change.to}${versions}${suffix}`,
    );
  }
  for (const tarball of result.tarballs) {
    const verb = result.dryRun ? 'plan' : 'wrote';
    const removedVerb = result.dryRun ? 'replace' : 'removed';
    const removed =
      tarball.replacedArchivePaths.length > 0
        ? `, ${removedVerb} ${tarball.replacedArchivePaths.join(', ')}`
        : '';
    lines.push(
      `  archive ${tarball.packageName} (${tarball.repository} ${tarball.tagName}, sha256 ${tarball.sha256.slice(0, 12)}): ${verb} ${tarball.archivePaths.join(', ')}${removed}`,
    );
  }
  for (const held of result.held) {
    lines.push(
      `  hold ${held.relativeManifestPath} [${held.section}] ${held.packageName}@${held.spec} at ${held.current}: ${held.reason}`,
    );
  }
  for (const skipped of result.skipped) {
    lines.push(
      `  skip ${skipped.relativeManifestPath} [${skipped.section}] ${skipped.packageName}@${skipped.spec}: ${skipped.reason}`,
    );
  }
  for (const unread of result.configNotRead) {
    lines.push(
      `  config not read ${unread.file} (${unread.reason}): passed over, as bun install passes it over`,
    );
  }
  for (const pin of result.pinned) {
    if (pin.changed) continue;
    lines.push(
      `  kept ${pin.relativeManifestPath} [${pin.section}] ${pin.packageName}@${pin.currentSpec} (${pin.pinKey}: ${pin.reason})`,
    );
  }
  for (const exempted of result.outdatedExempted) {
    const scope = exempted.row.workspace ? ` [${exempted.row.workspace}]` : '';
    lines.push(
      `  exempt ${exempted.row.packageName}${scope} (${exempted.row.current} -> ${exempted.row.latest}): ${exempted.reason}`,
    );
  }
  for (const copy of result.secondCopies ?? []) {
    const scope = copy.installRoot === '.' ? '' : ` in ${copy.installRoot}`;
    const asks = copy.asks === null ? '' : `, which asks for ${copy.asks}`;
    lines.push(
      `  second copy ${copy.packageName}${scope}: the project has ${copy.version}, and ${copy.under} brings ${copy.otherVersion}${asks}; one copy needs a release of ${copy.under} that takes ${copy.version}`,
    );
  }
  if (result.remainingUnpinnedStable.length > 0) {
    lines.push(
      `Remaining unpinned stable updates (${result.remainingUnpinnedStable.length}):`,
    );
    for (const row of result.remainingUnpinnedStable) {
      const scope = row.workspace ? ` [${row.workspace}]` : '';
      const note = row.note === undefined ? '' : ` — ${row.note}`;
      lines.push(
        `  ✗ ${row.packageName} (${row.section})${scope}: current ${row.current}, latest ${row.latest}${note}`,
      );
    }
  } else if (result.dryRun) {
    lines.push('Dry run complete (no manifests written, bun install/outdated skipped).');
  } else {
    lines.push(
      `✓ ${result.manifestsUpdated.length} manifest(s) updated; 0 unpinned stable updates remaining.`,
    );
  }
  return lines.join('\n');
}
