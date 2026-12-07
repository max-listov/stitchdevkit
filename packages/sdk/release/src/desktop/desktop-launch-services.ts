import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  forgetRegistration,
  type MacosCommandRunner,
} from 'stitchkit/service-host/macos';
import { orNullWhenAbsent } from '../../../src/index.ts';
import type { DesktopStepRunner } from './desktop-release-steps.ts';

const LAUNCHSERVICES_TIMEOUT_MS = 60_000;

/** Adapts `DesktopStepRunner` for `stitchkit/service-host/macos` so tests stay isolated from host `lsregister`. */
export function desktopMacosRunner(run: DesktopStepRunner): MacosCommandRunner {
  return {
    async runCommand(executable, args, options) {
      return await run({
        name: `launchservices ${path.basename(executable)}`,
        argv: [executable, ...args],
        timeoutMs: options?.timeoutMs ?? LAUNCHSERVICES_TIMEOUT_MS,
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.env ? { environment: options.env } : {}),
      });
    },
  };
}

/** Unregisters every unpacked `.app` bundle from LaunchServices before the scratch directory is deleted. */
export async function forgetUnpackedBundles(input: {
  unpackedDir: string;
  expectedAppPath?: string;
  run: DesktopStepRunner;
}): Promise<void> {
  const entries = await orNullWhenAbsent(() => readdir(input.unpackedDir));
  const candidates = new Set<string>();
  if (input.expectedAppPath) candidates.add(input.expectedAppPath);
  for (const entry of entries ?? []) {
    if (entry.endsWith('.app')) {
      candidates.add(path.join(input.unpackedDir, entry));
    }
  }
  const runner = desktopMacosRunner(input.run);
  const errors: unknown[] = [];
  for (const bundlePath of candidates) {
    try {
      await forgetRegistration({ bundlePath, runner });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `failed to unregister ${errors.length} unpacked bundles from LaunchServices`,
    );
  }
}
