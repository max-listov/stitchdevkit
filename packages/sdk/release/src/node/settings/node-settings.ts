import { existsSync } from 'node:fs';
import path from 'node:path';
import { type ProgramFolders, programFolders, SettingsError } from 'stitchkit/program';
import { CodedError } from '../../../../src/coded-error.ts';
import type { NodeSettings } from './contract.ts';
import { defineNodeSettings } from './definitions.ts';
import { OLDER_FILES } from './older-files.ts';
import {
  NODE_PROFILE_FILE,
  NODE_SETTINGS_FILE,
  nodeStateDirectory,
  olderProfileFile,
  olderSettingsPlaces,
} from './places.ts';

type NodeSettingsRefusalCode =
  /** A value cannot be read, or the file is not the settings of a node. */
  | 'node-settings-unreadable'
  /** The settings still lie in the files of an older version. */
  | 'node-settings-not-moved';

/** Why the settings of a node could not be read. */
export class NodeSettingsRefusal extends CodedError<NodeSettingsRefusalCode> {
  constructor(code: NodeSettingsRefusalCode, detail: string, options?: ErrorOptions) {
    super(code, `${code}: ${detail}`, options);
    this.name = 'NodeSettingsRefusal';
  }
}

/** The folders of a node whose settings lie in `directory`. */
export function nodeFoldersAt(directory: string): ProgramFolders {
  const folders = programFolders({
    name: 'stitchdevkit',
    kind: process.platform === 'linux' ? 'machine' : 'user',
  });
  return {
    ...folders,
    config: path.resolve(directory),
    state: nodeStateDirectory(directory),
  };
}

/** The older files that hold the settings and the profile of a node nobody moved yet. */
export function olderSettingsFiles(directory: string): string[] {
  const places = olderSettingsPlaces(directory);
  const profile = olderProfileFile(directory);
  const profileMoved =
    existsSync(path.join(directory, NODE_PROFILE_FILE)) || !existsSync(profile);
  const settings = OLDER_FILES.flatMap((file) =>
    (file.ofQueue ? places.queue : [places.node])
      .map((place) => path.join(place, file.name))
      .filter((candidate) => existsSync(candidate)),
  );
  return profileMoved ? settings : [...settings, profile];
}

/**
 * What the node's settings say now, read from `settings.json` in `directory`.
 *
 * `take` picks what the caller needs: a setting whose value cannot be read stops only the caller that
 * asks for it. A node that sets nothing answers with the defaults. A node whose settings still lie in
 * the files of an older version is refused by name, because reading it as «nothing is set» would let
 * its runs past the queue.
 */
export function readNodeSettings<T>(
  directory: string,
  take: (settings: NodeSettings) => T,
): T {
  const file = path.join(directory, NODE_SETTINGS_FILE);
  if (!existsSync(file)) {
    const [older] = olderSettingsFiles(directory);
    if (older !== undefined)
      throw new NodeSettingsRefusal(
        'node-settings-not-moved',
        `the settings of this node are still in ${path.dirname(older)} (${path.basename(older)}); update DevKit of this machine, or run \`devkit settings\` of this version as the owner of that folder: it moves them to ${file}`,
      );
  }
  try {
    return take(defineNodeSettings({ folders: nodeFoldersAt(directory) }).read());
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    throw new NodeSettingsRefusal(
      'node-settings-unreadable',
      `${file}: ${error.message}`,
      {
        cause: error,
      },
    );
  }
}
