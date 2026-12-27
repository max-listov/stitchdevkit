import path from 'node:path';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';

/** Where the node of a stand keeps its settings, and where it keeps its state: ports, journals, links. */
export function standNodePlaces(
  input: { platform?: NodeJS.Platform | undefined; homeDir?: string } = {},
): { policyDir: string; stateRoot: string } {
  const paths = hostAppsPlatformPaths({
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(input.homeDir === undefined ? {} : { homeDirectory: input.homeDir }),
  });
  return { policyDir: path.dirname(paths.profileFile), stateRoot: paths.stateRoot };
}
