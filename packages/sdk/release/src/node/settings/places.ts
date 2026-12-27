import path from 'node:path';
import { accountFolders, machineFolders } from '../../../../src/devkit-folders.ts';

/*
 * Where one node keeps its settings, and where versions of DevKit before `settings.json` look for
 * them. A node on macOS belongs to an account, so its folders lie under that account's home; every
 * path here is derived from the settings directory, and a staged node answers for itself.
 */

/** The file that holds every setting of a node. */
export const NODE_SETTINGS_FILE = 'settings.json';

/** The file beside the settings that says which node this is; the installer writes it, not a person. */
export const NODE_PROFILE_FILE = 'profile.json';

const ACCOUNT_SETTINGS = path.relative(path.sep, accountFolders(path.sep).config);
const MACHINE_SETTINGS = machineFolders().config;

/** The home of the account a settings directory belongs to, or `null` for one of a whole machine. */
function accountHomeOf(directory: string): string | null {
  const resolved = path.resolve(directory);
  return resolved.endsWith(`${path.sep}${ACCOUNT_SETTINGS}`)
    ? resolved.slice(0, -(ACCOUNT_SETTINGS.length + 1)) || path.sep
    : null;
}

/** The state folder of the account a settings directory belongs to: its queue lies there. */
export function accountStateDirectory(directory: string): string | null {
  const home = accountHomeOf(directory);
  return home === null ? null : accountFolders(home).state;
}

/** Where the journal and the lock of the settings in `directory` lie: the state folder of the same node. */
export function nodeStateDirectory(directory: string): string {
  const resolved = path.resolve(directory);
  if (resolved.endsWith(MACHINE_SETTINGS))
    return machineFolders(resolved.slice(0, -MACHINE_SETTINGS.length) || path.sep).state;
  return accountStateDirectory(resolved) ?? resolved;
}

/** Where an older DevKit reads the node's own files, and where it reads the files of the queue. */
export interface OlderSettingsPlaces {
  readonly node: string;
  /** First to last, as the older reader asks them. */
  readonly queue: readonly string[];
}

/** Where versions before `settings.json` look for the profile of the node. */
export function olderProfileFile(directory: string): string {
  const { node } = olderSettingsPlaces(directory);
  return path.join(
    node,
    accountHomeOf(directory) === null ? 'apps-profile.json' : 'profile.json',
  );
}

export function olderSettingsPlaces(directory: string): OlderSettingsPlaces {
  const home = accountHomeOf(directory);
  const account = accountStateDirectory(directory);
  if (home === null || account === null) return { node: directory, queue: [directory] };
  // program-folder: where versions before `settings.json` keep the files of a node on macOS.
  const node = path.join(home, 'Library', 'Application Support', 'StitchDevKit', 'apps');
  return { node, queue: [node, account] };
}
