import type { UpgradeDependenciesResult } from './upgrade.ts';

export const DEPS_USAGE = 'Usage: devkit-deps upgrade [--dry-run] [--json] [--cwd <dir>]';

export class DepsCliUsageError extends Error {}

export type ParsedDepsCliArgs =
  | { readonly kind: 'help' }
  | {
      readonly kind: 'upgrade';
      readonly cwd: string;
      readonly dryRun: boolean;
      readonly json: boolean;
    };

/** Parse argv for `devkit-deps`. */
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
    } else {
      throw new DepsCliUsageError(`Unknown argument: ${arg}`);
    }
  }
  return { kind: 'upgrade', cwd, dryRun, json };
}

/** Format a human-readable summary of `upgradeDependencies`. */
export function formatUpgradeReport(result: UpgradeDependenciesResult): string {
  const lines: string[] = [];
  const mode = result.dryRun ? 'dry-run' : 'upgrade';
  lines.push(
    `devkit-deps ${mode}: scanned ${result.manifestsScanned} manifest(s), ${result.changes.length} change(s), ${result.pinned.length} pinned`,
  );
  for (const change of result.changes) {
    const suffix = change.reason ? ` (${change.reason})` : '';
    lines.push(
      `  ${change.kind === 'pinned' ? 'pin' : 'bump'} ${change.relativeManifestPath} [${change.section}] ${change.packageName}: ${change.from} -> ${change.to}${suffix}`,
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
  if (result.remainingUnpinnedStable.length > 0) {
    lines.push(
      `Remaining unpinned stable updates (${result.remainingUnpinnedStable.length}):`,
    );
    for (const row of result.remainingUnpinnedStable) {
      const scope = row.workspace ? ` [${row.workspace}]` : '';
      lines.push(
        `  ✗ ${row.packageName} (${row.section})${scope}: current ${row.current}, latest ${row.latest}`,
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
