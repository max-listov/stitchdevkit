import path from 'node:path';
import type { LogFile, LogInventory } from './baseline-contract.ts';
import { isPm2Rotation } from './log-file-safety.ts';
import type { EpochSourceSpec } from './window-contract.ts';

/** Why each file or source the declarations name could not be listed, as the window reports it. */
function unlistedFor(inventory: LogInventory, origin: string): string[] {
  return [
    ...inventory.unavailable
      .filter((entry) => entry.origin === origin)
      .map((entry) => entry.reason),
    ...inventory.blocked
      .filter((entry) => entry.origin === origin)
      .map((entry) => `${entry.reason}: ${path.basename(entry.path)}`),
  ];
}

/**
 * The window's sources from the one inventory a reset also acts on: a source is a declared
 * origin (a process, a route log, a declared extra log) with its active files and rotations.
 * An origin none of whose files could be listed is still a source, with no files and the
 * reasons: it reads as unavailable, never as absent.
 *
 * PM2's combined file repeats stdout and stderr line for line, so it and its rotations
 * are left out: reading them would count every record twice.
 */
export function windowSources(inventory: LogInventory): EpochSourceSpec[] {
  const combined = inventory.files
    .filter((file) => file.kind === 'pm2-combined')
    .map((file) => ({
      origin: file.origin,
      dir: path.dirname(file.path),
      path: file.path,
    }));
  const repeatsCombined = (file: LogFile) =>
    file.kind === 'pm2-combined' ||
    (file.kind === 'pm2-rotation' &&
      combined.some(
        (active) =>
          active.origin === file.origin &&
          active.dir === path.dirname(file.path) &&
          isPm2Rotation(path.basename(file.path), active.path),
      ));
  const sources = new Map<string, EpochSourceSpec>(
    inventory.sources.map(({ origin, kind }) => [
      origin,
      { id: origin, kind, files: [], unlisted: unlistedFor(inventory, origin) },
    ]),
  );
  for (const file of inventory.files)
    if (!repeatsCombined(file)) sources.get(file.origin)?.files.push(file.path);
  return [...sources.values()];
}
