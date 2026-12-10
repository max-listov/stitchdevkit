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

/**
 * A LaunchServices step that failed. The swap does not depend on it, so it is not a refusal, but it
 * is said: a bundle macOS still knows at a dead path, or does not know at the live one, opens the
 * wrong build or none, and nothing else would tell the operator why.
 */
export interface LaunchServicesFailure {
  readonly step: 'forget' | 'register';
  readonly bundlePath: string;
  readonly cause: unknown;
}

export type BundleSwapResult =
  | { readonly status: 'no-staged' }
  | {
      readonly status: 'swapped';
      readonly launchServicesFailures: readonly LaunchServicesFailure[];
    }
  | {
      readonly status: 'rolled-back';
      readonly cause: unknown;
      readonly launchServicesFailures: readonly LaunchServicesFailure[];
    };

/** One line per failed LaunchServices step, for the runner's log. */
export function describeLaunchServicesFailure(failure: LaunchServicesFailure): string {
  const reason =
    failure.cause instanceof Error ? failure.cause.message : String(failure.cause);
  return `LaunchServices could not ${failure.step} ${failure.bundlePath}: ${reason}`;
}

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
  const launchServicesFailures: LaunchServicesFailure[] = [];
  const step =
    (name: LaunchServicesFailure['step'], run: (target: string) => Promise<void>) =>
    async (bundlePath: string): Promise<void> => {
      try {
        await run(bundlePath);
      } catch (cause) {
        launchServicesFailures.push({ step: name, bundlePath, cause });
      }
    };
  const forget = step('forget', ports.forgetRegistration ?? defaultForgetRegistration);
  const register = step('register', ports.registerBundle ?? defaultRegisterBundle);

  const hadLiveApp = await ports.exists(appPath);
  if (hadLiveApp) {
    if (await ports.exists(previous)) {
      await forget(previous);
    }
    await ports.remove(previous);
    await forget(appPath);
    await ports.rename(appPath, previous);
  }

  await forget(staged);
  try {
    await ports.rename(staged, appPath);
  } catch (cause) {
    if (await ports.exists(previous)) {
      await ports.rename(previous, appPath);
      await register(appPath);
    }
    return { status: 'rolled-back', cause, launchServicesFailures };
  }

  if (await ports.exists(appPath)) {
    if (await ports.exists(previous)) {
      await forget(previous);
    }
    await ports.remove(previous);
    await register(appPath);
  }
  return { status: 'swapped', launchServicesFailures };
}
