import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ProgramRegistrationSchema } from 'stitchkit/products';
import { registerProgram } from 'stitchkit/products/install';
import { underNodeRoot } from '../../../../src/node-target-root.ts';
import { DEVKIT_PROGRAM } from '../../cli/program-identity.ts';

/**
 * Where StitchMux reads installed programs (`~/.config/stitchmux/programs`).
 * Rooted under `targetRoot` when staged so tests never touch the real home directory.
 */
export function stitchmuxProgramsDirectory(
  input: { homeDirectory?: string; targetRoot?: string } = {},
): string {
  const targetRoot = path.resolve(input.targetRoot ?? '/');
  const homeDirectory = path.resolve(input.homeDirectory ?? homedir());
  const rootedHome = underNodeRoot(targetRoot, homeDirectory);
  return path.join(rootedHome, '.config', 'stitchmux', 'programs');
}

/** The command path currently recorded in `devkit.json`, or `null` when absent or unreadable. */
function recordedCommandPath(directory: string): string | null {
  const file = path.join(directory, `${DEVKIT_PROGRAM.name}.json`);
  if (!existsSync(file)) return null;
  try {
    const parsed = ProgramRegistrationSchema.safeParse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    return parsed.success ? (parsed.data.command[0] ?? null) : null;
  } catch {
    // tolerates: a corrupt file is replaced by a fresh registration below.
    return null;
  }
}

type DevkitProgramRegistrationOutcome =
  'registered' | 'unchanged' | 'kept-node' | 'failed';

/**
 * Register an installed `devkit` command in `~/.config/stitchmux/programs/devkit.json`.
 *
 * - A node installation (`scope: 'node'`) takes precedence over a standalone user installation:
 *   a standalone install never overwrites an existing entry whose other command still exists on disk.
 * - On `{ status: 'failed', reason }` from `registerProgram`, prints the reason on stderr and
 *   returns `'failed'` so an install or update never aborts or rolls back over StitchMux's list.
 */
export function registerInstalledDevkit(input: {
  readonly commandPath: string;
  readonly homeDirectory?: string;
  readonly targetRoot?: string;
  readonly scope: 'node' | 'standalone';
  readonly warn?: (message: string) => void;
}): DevkitProgramRegistrationOutcome {
  const directory = stitchmuxProgramsDirectory({
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  });
  const commandPath = path.resolve(input.commandPath);
  if (input.scope === 'standalone') {
    const existing = recordedCommandPath(directory);
    if (existing !== null && existing !== commandPath && existsSync(existing)) {
      return 'kept-node';
    }
  }
  const result = registerProgram(
    { directory, id: DEVKIT_PROGRAM.name },
    { name: DEVKIT_PROGRAM.title, command: [commandPath] },
  );
  if (result.status === 'failed') {
    (input.warn ?? console.error)(
      `! devkit program registration skipped: ${result.reason}`,
    );
    return 'failed';
  }
  return result.status;
}
