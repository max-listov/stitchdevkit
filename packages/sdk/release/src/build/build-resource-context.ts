import { AsyncLocalStorage } from 'node:async_hooks';
import type { BuildResourcePolicy } from './build-resource-contract.ts';
import {
  createLocalBuildMemoryAdmission,
  type LocalBuildMemoryAdmission,
} from './local-build-memory.ts';

interface BuildExecution {
  policy: BuildResourcePolicy | null;
  stateRoot: string;
  assertNotCancelled: () => Promise<void>;
  signal?: AbortSignal;
  /** The platform the bounds are asked of; absent means this process's own, which is what a node is. */
  platform?: NodeJS.Platform;
}
export const buildExecution = new AsyncLocalStorage<BuildExecution>();
/** Local feedback is not transferable evidence of node resource enforcement. */
export const localBuildResourceCheck = new AsyncLocalStorage<LocalBuildMemoryAdmission>();

/** Every local feedback entrypoint shares one aggregate admission queue. */
export function runLocalBuildResourceCheck<T>(
  execute: () => Promise<T>,
  options: Parameters<typeof createLocalBuildMemoryAdmission>[0] = {},
): Promise<T> {
  return localBuildResourceCheck.run(createLocalBuildMemoryAdmission(options), execute);
}
