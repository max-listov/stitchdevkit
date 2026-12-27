import path from 'node:path';
import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { RELEASE_STATE_ROOT_ENV } from '../../../src/application-state-root.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';

/**
 * The state names of a project, all pointed at a root of the gates' own: `DEVKIT_RELEASE_STATE_ROOT`,
 * every declared `stateRootEnv`, and every `statePathsEnv`. A state path that lies under the
 * deployment's state keeps its place under the gates' root. One outside it, an existing data
 * directory a project adopted, gets a directory of its own under the gates' root
 * (`paths/<NAME>`). The gates then read and write nothing the serving release holds.
 *
 * Every command that prepares or judges a candidate gets these: generate, the gates on a node,
 * the source gates another machine runs and the producer's gates. Generate's witness carries its
 * environment, and a gate that saw another one would run generate again.
 */
export function gateStateEnvironment(input: {
  project: RepositoryReleaseProject;
  stateRoot: string;
  /** The deployment's state root, under which a declared state path keeps its relative place. */
  deploymentStateRoot?: string;
}): Record<string, string> {
  const environment: Record<string, string> = {
    [RELEASE_STATE_ROOT_ENV]: input.stateRoot,
  };
  const seenPaths = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const process of input.project.processes) {
    for (const [name, value] of Object.entries(process.statePathsEnv)) {
      const existing = seenPaths.get(name);
      if (existing !== undefined && existing !== value) ambiguous.add(name);
      else seenPaths.set(name, value);
    }
  }
  for (const process of input.project.processes) {
    for (const name of process.stateRootEnv) environment[name] = input.stateRoot;
    for (const [name, value] of Object.entries(process.statePathsEnv)) {
      if (ambiguous.has(name)) {
        environment[name] = path.join(input.stateRoot, 'paths', name);
        continue;
      }
      const relative = isAbsolutePath(value)
        ? input.deploymentStateRoot === undefined
          ? null
          : path.relative(input.deploymentStateRoot, value)
        : value;
      environment[name] =
        relative !== null && !relative.startsWith('..') && !path.isAbsolute(relative)
          ? path.join(input.stateRoot, relative)
          : path.join(input.stateRoot, 'paths', name);
    }
  }
  return environment;
}
