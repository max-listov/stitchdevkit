import { rename, rm } from 'node:fs/promises';
import {
  forgetRegistration,
  isHostLaunchServicesDisabled,
  registerBundle,
} from 'stitchkit/service-host/macos';
import { lstatOrNull } from '../../../src/fs-presence.ts';

/** Filesystem and LaunchServices hooks for `swapAppBundle`, injectable for deterministic tests. */
export interface BundleSwapPorts {
  exists(target: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  remove(target: string): Promise<void>;
  forgetRegistration?(target: string): Promise<void>;
  registerBundle?(target: string): Promise<void>;
}

export type BundleSwapResult =
  | { readonly status: 'no-staged' }
  | { readonly status: 'swapped' }
  | { readonly status: 'rolled-back'; readonly cause: unknown };

async function defaultForgetRegistration(target: string): Promise<void> {
  if (process.platform !== 'darwin' || isHostLaunchServicesDisabled()) return;
  await forgetRegistration({ bundlePath: target });
}

async function defaultRegisterBundle(target: string): Promise<void> {
  if (process.platform !== 'darwin' || isHostLaunchServicesDisabled()) return;
  await registerBundle({ bundlePath: target });
}

const defaultBundleSwapPorts: BundleSwapPorts = {
  exists: async (target) => (await lstatOrNull(target)) !== null,
  rename,
  remove: (target) => rm(target, { recursive: true, force: true }),
  forgetRegistration: defaultForgetRegistration,
  registerBundle: defaultRegisterBundle,
};

/**
 * Atomically replace `<appPath>` with `<appPath>.staged` using renames and ordered LaunchServices
 * cleanup/registration.
 *
 * Unregisters displaced bundle paths via `forgetRegistration` before removing them so macOS `lsd`
 * does not retain dead records, moves an existing `<appPath>` to `<appPath>.previous` first
 * (never deleting `.previous` if `<appPath>` is absent), then commits `<appPath>.staged -> <appPath>`.
 * If the commit rename fails, restores `<appPath>.previous -> <appPath>`, re-registers it, and
 * leaves `<appPath>.staged` untouched for inspection. Removes `.previous` only after the new
 * `<appPath>` is verified in place, then registers `<appPath>`.
 */
export async function swapAppBundle(
  appPath: string,
  ports: BundleSwapPorts = defaultBundleSwapPorts,
): Promise<BundleSwapResult> {
  const staged = `${appPath}.staged`;
  const previous = `${appPath}.previous`;
  if (!(await ports.exists(staged))) return { status: 'no-staged' };
  const forget = ports.forgetRegistration ?? defaultForgetRegistration;
  const register = ports.registerBundle ?? defaultRegisterBundle;

  const hadLiveApp = await ports.exists(appPath);
  if (hadLiveApp) {
    if (await ports.exists(previous)) {
      // tolerates: best-effort LaunchServices cleanup before deleting a stale previous bundle.
      await forget(previous).catch(() => undefined);
    }
    await ports.remove(previous);
    // tolerates: best-effort LaunchServices unregister before moving the live bundle aside.
    await forget(appPath).catch(() => undefined);
    await ports.rename(appPath, previous);
  }

  // tolerates: best-effort LaunchServices unregister of the staged path before commit rename.
  await forget(staged).catch(() => undefined);
  try {
    await ports.rename(staged, appPath);
  } catch (cause) {
    if (await ports.exists(previous)) {
      await ports.rename(previous, appPath);
      // tolerates: best-effort LaunchServices restore after rolling back to the previous bundle.
      await register(appPath).catch(() => undefined);
    }
    return { status: 'rolled-back', cause };
  }

  if (await ports.exists(appPath)) {
    if (await ports.exists(previous)) {
      // tolerates: best-effort LaunchServices unregister before deleting the displaced bundle.
      await forget(previous).catch(() => undefined);
    }
    await ports.remove(previous);
    // tolerates: best-effort LaunchServices registration of the newly committed dev bundle.
    await register(appPath).catch(() => undefined);
  }
  return { status: 'swapped' };
}
