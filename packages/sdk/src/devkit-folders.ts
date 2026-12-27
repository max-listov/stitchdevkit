import { homedir } from 'node:os';
import path from 'node:path';
import type { ProgramFolders } from 'stitchkit/program';

/*
 * The folders of DevKit itself. A node of a whole Linux machine has the ones of the machine, a node
 * of an account and everything a person runs in a checkout have the ones of the account.
 *
 * They are the ones `programFolders` of `stitchkit/program` gives, and a test compares the two. They are
 * written here because a program that only reads a node bundles these modules, and it may hold another
 * version of StitchKit.
 */

export type DevkitFolders = Pick<ProgramFolders, 'config' | 'data' | 'state' | 'cache'>;

/** The folders on a machine, where `root` stands for `/` of a staged one. */
export function machineFolders(root: string = path.sep): DevkitFolders {
  return {
    config: path.join(root, 'etc/stitchdevkit'),
    data: path.join(root, 'var/lib/stitchdevkit'),
    state: path.join(root, 'var/lib/stitchdevkit/state'),
    cache: path.join(root, 'var/cache/stitchdevkit'),
  };
}

/** The folders of the account whose home is `home`. */
// program-folder: the one place where DevKit names its folders, for readers that carry no StitchKit.
export function accountFolders(home: string): DevkitFolders {
  return {
    config: path.join(home, '.config/stitchdevkit'),
    data: path.join(home, '.local/share/stitchdevkit'),
    state: path.join(home, '.local/state/stitchdevkit'),
    cache: path.join(home, '.cache/stitchdevkit'),
  };
}

const HOME_FOLDERS = {
  cache: { variable: 'XDG_CACHE_HOME', below: '.cache' },
  state: { variable: 'XDG_STATE_HOME', below: path.join('.local', 'state') },
} as const;

/**
 * Where a run keeps what it leaves for the next one: the folder of all programs its environment names,
 * or `null` when it names none. A gate gives its stages a `HOME` or an `XDG_*` of their own, so that
 * they touch nothing of the account; the home the system has for the account would lead them back.
 */
export function runHomeFolder(
  kind: keyof typeof HOME_FOLDERS,
  environment: Readonly<Record<string, string | undefined>>,
): string | null {
  const { variable, below } = HOME_FOLDERS[kind];
  const named = environment[variable]?.trim();
  if (named && path.isAbsolute(named)) return named;
  const home = environment.HOME?.trim();
  return home && path.isAbsolute(home) ? path.join(home, below) : null;
}

/** DevKit's own folder in `runHomeFolder`, or the one of the account when the environment names none. */
export function runFolder(
  kind: keyof typeof HOME_FOLDERS,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const home = runHomeFolder(kind, environment);
  return home === null
    ? accountFolders(homedir())[kind]
    : path.join(home, 'stitchdevkit');
}
