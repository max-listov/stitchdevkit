import { realpath } from 'node:fs/promises';
import type { DevStandDeclaration, DevStandRole } from './contract.ts';
import {
  resolveAccessibleDevStandExecutable,
  resolveDevStandExecutablePath,
  verifyDevStandExecutable,
} from './executable.ts';
import {
  type EffectiveDevStandOptions,
  readDevStandHostDefaults,
  resolveEffectiveDevStandOptions,
} from './host-defaults.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  type DevStandHostDriver,
  type DevStandResolvedIdentity,
  resolveDevStandIdentity,
} from './host-driver.ts';
import { verifyDevStandEnvFile } from './ownership.ts';

/** What a command of `devkit-dev` was given about who runs the stand and with which bun. */
export interface DevStandOptionInput {
  repoRoot: string;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  /** Already read by the caller; `undefined` reads them from the driver's policy directory. */
  hostDefaults?: DevStandHostDefaults | null;
}

/** The options one command resolves once: the repository, the host defaults and their merge. */
export interface DevStandHostOptions {
  canonicalRepoRoot: string;
  hostDefaults: DevStandHostDefaults | null;
  effective: EffectiveDevStandOptions;
}

/** The identity the merged options ask for, as `resolveDevStandIdentity` takes it. */
export function identityRequestOf(effective: EffectiveDevStandOptions): {
  user?: string;
  group?: string;
  allowRoot: boolean;
} {
  return {
    ...(effective.user !== undefined ? { user: effective.user } : {}),
    ...(effective.group !== undefined ? { group: effective.group } : {}),
    allowRoot: effective.allowRoot,
  };
}

/**
 * Read the host defaults (unless given) and merge the command's options over them. Every
 * command of `devkit-dev` that renders or starts a stand begins here, so each reads them the
 * same way and none of them by a copy of its own.
 */
export async function readDevStandHostOptions(
  input: DevStandOptionInput,
  driver: DevStandHostDriver,
): Promise<DevStandHostOptions> {
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const hostDefaults =
    input.hostDefaults !== undefined
      ? input.hostDefaults
      : await readDevStandHostDefaults(driver.policyDir);
  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...(input.user !== undefined ? { user: input.user } : {}),
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });
  return { canonicalRepoRoot, hostDefaults, effective };
}

/** The identity the stand's units run as, from the merged options. */
export async function resolveDevStandHostIdentity(
  options: DevStandHostOptions,
  driver: DevStandHostDriver,
): Promise<DevStandResolvedIdentity> {
  return await resolveDevStandIdentity({
    canonicalRepoRoot: options.canonicalRepoRoot,
    driver,
    ...identityRequestOf(options.effective),
  });
}

/** How a role's executable is looked for: the merged bun and bin directories, the driver's lookup. */
export interface DevStandExecutableLookup {
  bunPath?: string;
  preferredBinDirs?: readonly string[];
}

/**
 * The executable of every role, by role id. `verify` refuses a file the identity cannot run, as
 * `apply` and `up` must; `observe` takes the best candidate, as `explain` and `status` do, and on
 * a host without POSIX identities (`uid < 0`) resolves the path alone.
 */
export async function resolveDevStandRoleExecutables(input: {
  roles: readonly DevStandRole[];
  canonicalRepoRoot: string;
  lookup: DevStandExecutableLookup;
  driver: DevStandHostDriver;
  identity: DevStandResolvedIdentity;
  mode: 'verify' | 'observe';
}): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  for (const role of input.roles) {
    const base = {
      declared: role.command.executable,
      canonicalRepoRoot: input.canonicalRepoRoot,
      ...(input.lookup.bunPath !== undefined ? { bunPath: input.lookup.bunPath } : {}),
      which: input.driver.which,
      ...(input.driver.whichAll !== undefined ? { whichAll: input.driver.whichAll } : {}),
      ...(input.lookup.preferredBinDirs !== undefined
        ? { preferredBinDirs: input.lookup.preferredBinDirs }
        : {}),
    };
    resolved[role.id] =
      input.mode === 'verify'
        ? await verifyDevStandExecutable({ ...base, identity: input.identity })
        : input.identity.uid >= 0
          ? await resolveAccessibleDevStandExecutable({
              ...base,
              identity: input.identity,
              strict: false,
            })
          : resolveDevStandExecutablePath(base);
  }
  return resolved;
}

/** Refuse an `envFile` of the stand or of one of `roles` the identity cannot read safely. */
export async function verifyDevStandEnvFiles(input: {
  declaration: DevStandDeclaration;
  roles: readonly DevStandRole[];
  canonicalRepoRoot: string;
  identity: DevStandResolvedIdentity;
}): Promise<void> {
  const files = new Set([
    ...(input.declaration.envFile !== undefined ? [input.declaration.envFile] : []),
    ...input.roles.flatMap((role) => (role.envFile !== undefined ? [role.envFile] : [])),
  ]);
  for (const relativeEnvFile of files)
    await verifyDevStandEnvFile({
      canonicalRepoRoot: input.canonicalRepoRoot,
      relativeEnvFile,
      identity: input.identity,
    });
}
