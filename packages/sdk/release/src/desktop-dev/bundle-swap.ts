import { rename, rm } from 'node:fs/promises';
import { lstatOrNull } from '../../../src/fs-presence.ts';

/** Filesystem hooks for `swapAppBundle`, injectable so rollback paths can be proven deterministically. */
export interface BundleSwapPorts {
  exists(target: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  remove(target: string): Promise<void>;
}

export type BundleSwapResult =
  | { readonly status: 'no-staged' }
  | { readonly status: 'swapped' }
  | { readonly status: 'rolled-back'; readonly cause: unknown };

const defaultBundleSwapPorts: BundleSwapPorts = {
  exists: async (target) => (await lstatOrNull(target)) !== null,
  rename,
  remove: (target) => rm(target, { recursive: true, force: true }),
};

/**
 * Atomically replace `<appPath>` with `<appPath>.staged` using renames only.
 *
 * Moves an existing `<appPath>` to `<appPath>.previous` first (never deleting `.previous` if
 * `<appPath>` is absent), then commits `<appPath>.staged -> <appPath>`. If the commit rename
 * fails, restores `<appPath>.previous -> <appPath>` and leaves `<appPath>.staged` untouched for
 * inspection. Removes `.previous` only after the new `<appPath>` is verified in place.
 */
export async function swapAppBundle(
  appPath: string,
  ports: BundleSwapPorts = defaultBundleSwapPorts,
): Promise<BundleSwapResult> {
  const staged = `${appPath}.staged`;
  const previous = `${appPath}.previous`;
  if (!(await ports.exists(staged))) return { status: 'no-staged' };

  const hadLiveApp = await ports.exists(appPath);
  if (hadLiveApp) {
    await ports.remove(previous);
    await ports.rename(appPath, previous);
  }

  try {
    await ports.rename(staged, appPath);
  } catch (cause) {
    if (await ports.exists(previous)) {
      await ports.rename(previous, appPath);
    }
    return { status: 'rolled-back', cause };
  }

  if (await ports.exists(appPath)) {
    await ports.remove(previous);
  }
  return { status: 'swapped' };
}
