import path from 'node:path';
import { accountFolders, machineFolders } from '../../../src/devkit-folders.ts';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import { NODE_PROFILE_FILE } from '../node/settings/places.ts';
import { defaultDarwinLaunchdPaths } from '../supervisor/launchd-managed-plist.ts';

const PROFILE_SUFFIX = path.join(machineFolders().config, NODE_PROFILE_FILE);
const DARWIN_PROFILE_SUFFIX = path.join(
  accountFolders(path.sep).config,
  NODE_PROFILE_FILE,
);

/*
 * Where the units and agents of a node lie. They belong to the same root as its profile: a node staged
 * under a root of its own, by `DEVKIT_NODE_ROOT` or by the profile a caller names, never answers with
 * what the machine runs. `null` says that the profile lies outside a node's layout, so nothing is known.
 */

/** The root of the layout a file lies in, when it ends in one of the places that layout has for it. */
function rootOfLayout(file: string, suffixes: readonly string[]): string | null {
  const normalized = path.resolve(file);
  const suffix = suffixes.find((one) => normalized.endsWith(one));
  return suffix === undefined
    ? null
    : normalized.slice(0, -suffix.length) || path.posix.sep;
}

/** The directory of the systemd units; a directory the caller names, or its `null`, is the answer. */
export function systemdUnitDirectory(input: {
  profileFile?: string | undefined;
  targetRoot?: string | undefined;
  systemdUnitDir?: string | null | undefined;
}): string | null {
  if (input.systemdUnitDir !== undefined) return input.systemdUnitDir;
  const root =
    input.targetRoot === undefined && input.profileFile !== undefined
      ? rootOfLayout(input.profileFile, [PROFILE_SUFFIX])
      : nodeTargetRoot({ targetRoot: input.targetRoot });
  return root === null ? null : path.join(root, 'etc/systemd/system');
}

/** The directory of the launchd agents, by the same rule; the root there is the home of the account. */
export function launchdAgentsDirectory(input: {
  profileFile?: string | undefined;
  targetRoot?: string | undefined;
  launchdHomeDir?: string | undefined;
  launchdAgentsDir?: string | null | undefined;
}): string | null {
  if (input.launchdAgentsDir !== undefined) return input.launchdAgentsDir;
  if (
    input.launchdHomeDir === undefined &&
    input.targetRoot === undefined &&
    input.profileFile !== undefined
  ) {
    const home = rootOfLayout(input.profileFile, [DARWIN_PROFILE_SUFFIX]);
    return home === null ? null : path.join(home, 'Library/LaunchAgents');
  }
  return defaultDarwinLaunchdPaths({
    ...(input.launchdHomeDir === undefined ? {} : { homeDir: input.launchdHomeDir }),
    ...(input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot }),
  }).agentsDir;
}
