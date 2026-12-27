import path from 'node:path';

/*
 * macOS names a process after the file it was started from, so every program run by Bun is `bun` in
 * the list of processes and nobody can tell whose it is. A clone of the runtime under the name of the
 * job shows that name, keeps the signature and takes no space on APFS. A directory where `bun` and
 * `node` lead to such clones, first on `PATH`, gives the name to everything the job starts.
 *
 *     <home>/.local/state/stitchdevkit/process-names/<owner>/
 *       bun/<name>                the runtime of the job; bun and bunx beside it lead to it
 *       node/bin/<name>-node      beside node/lib, which Node loads its library from; node leads to
 *                                 it, npm and npx to those of the installed Node
 *       path/{bun,bunx,node}      links to the two, first on PATH
 *
 * The signed launcher makes them (`macos-bundle/launcher-names.ts`): it runs at every start of a job,
 * so a runtime that was upgraded since is cloned anew. The owner is the label of a job, or
 * `run.<name>` for the commands of `devkit run`. The place has no spaces: it is `process.execPath`
 * of the job, and scripts that call it do not always quote it.
 */
export const PROCESS_NAMES_PLACE = '.local/state/stitchdevkit/process-names';

/** macOS keeps this many characters of a name; it shows the beginning of a longer one. */
export const PROCESS_NAME_LIMIT = 31;

/** The short name of a job whose label is too long to be one. */
export const PROCESS_NAME_ENVIRONMENT = 'DEVKIT_PROCESS_NAME';

type NamedRuntime = 'bun' | 'node';

const NAMED_FILE =
  /\/\.local\/state\/stitchdevkit\/process-names\/[^/]+\/(?:(bun)|(node)\/bin|path)\/([^/]+)$/;

/** Whether a directory of `PATH` holds the named runtimes of one job, which end with that job. */
export function isProcessNamesDirectory(directory: string): boolean {
  return `${directory}/`.includes(`/${PROCESS_NAMES_PLACE}/`);
}

/** A `PATH` without the named runtimes: what is found on it may be given to another job. */
export function pathWithoutProcessNames(searched: string): string {
  return searched
    .split(path.delimiter)
    .filter((directory) => !isProcessNamesDirectory(directory))
    .join(path.delimiter);
}

/** The runtime behind a named file, or `null` for any other file. */
function namedRuntime(file: string): NamedRuntime | null {
  const match = NAMED_FILE.exec(file);
  if (!match || (match[2] && (match[3] === 'npm' || match[3] === 'npx'))) return null;
  if (match[1] || match[2]) return match[1] ? 'bun' : 'node';
  return match[3] === 'node' ? 'node' : 'bun';
}

/**
 * The name of the program in `file`: the name of the file, or the runtime a job runs under its own
 * name. Code that asks whether a program is Bun or Node asks this, not `path.basename`.
 */
export function programNameOf(file: string): string {
  return namedRuntime(file) ?? path.basename(file);
}
