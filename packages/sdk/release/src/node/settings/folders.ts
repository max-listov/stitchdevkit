import path from 'node:path';
import type { ProgramFolders } from 'stitchkit/program';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { nodeFoldersAt } from './node-settings.ts';

/** The folders of the node this program works for: its settings lie beside its profile. */
export function nodeFolders(
  input: { platform?: NodeJS.Platform; homeDirectory?: string; targetRoot?: string } = {},
): ProgramFolders {
  return nodeFoldersAt(path.dirname(hostAppsPlatformPaths(input).profileFile));
}
