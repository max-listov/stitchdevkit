import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import {
  readDevStandHostDefaults,
  resolveEffectiveDevStandOptions,
} from '../dev-stand/host-defaults.ts';
import type { DevStandHostDefaults } from '../dev-stand/host-defaults-contract.ts';
import {
  type DevStandHostDriver,
  type DevStandResolvedIdentity,
  resolveDevStandIdentity,
} from '../dev-stand/host-driver.ts';
import { type NodeProfile, readNodeProfile } from '../node/settings/node-profile.ts';
import { NodeSettingsRefusal } from '../node/settings/node-settings.ts';
import {
  DEFAULT_QUICK_RUN_CPU_PERCENT,
  DEFAULT_QUICK_RUN_MEMORY_MB,
  QuickRunRefusal,
} from './contract.ts';

/** Merged node defaults and CLI overrides resolved for a quick-run start. */
interface ResolvedQuickRunDefaults {
  identity: DevStandResolvedIdentity;
  memoryMb: number;
  cpuPercent: number;
  bunPath?: string;
  preferredBinDirs?: readonly string[];
}

function readQuickRunNodeProfile(settingsDirectory: string): NodeProfile {
  try {
    return readNodeProfile(settingsDirectory);
  } catch (error) {
    if (!(error instanceof NodeSettingsRefusal)) throw error;
    throw new QuickRunRefusal('quick-run-policy-refused', error.message, {
      cause: error,
    });
  }
}

function mapDevStandIdentityError(error: unknown): never {
  if (error instanceof DevStandRunnerRefusal) {
    if (error.code === 'dev-stand-root-user-refused') {
      throw new QuickRunRefusal('quick-run-root-user-refused', error.message, {
        cause: error,
      });
    }
    if (error.code === 'dev-stand-identity-invalid') {
      throw new QuickRunRefusal('quick-run-identity-invalid', error.message, {
        cause: error,
      });
    }
    if (error.code === 'dev-stand-policy-refused') {
      throw new QuickRunRefusal('quick-run-policy-refused', error.message, {
        cause: error,
      });
    }
  }
  throw error;
}

/**
 * Resolve runtime identity, resource limits, and Bun lookup defaults from CLI overrides,
 * the settings `stand-defaults`, `app-account` and `app-budget`, refusing root by default.
 */
export async function resolveQuickRunDefaults(input: {
  canonicalCwd: string;
  driver: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  memoryMb?: number;
  cpuPercent?: number;
}): Promise<ResolvedQuickRunDefaults> {
  let hostDefaults: DevStandHostDefaults | null;
  try {
    hostDefaults = readDevStandHostDefaults(input.driver.policyDir);
  } catch (error) {
    mapDevStandIdentityError(error);
  }
  const nodeProfile = readQuickRunNodeProfile(input.driver.policyDir);

  const profileService =
    nodeProfile?.service !== undefined && nodeProfile.service !== 'dynamic'
      ? nodeProfile.service
      : null;

  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...(input.user !== undefined ? { user: input.user } : {}),
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.allowRoot ? { allowRoot: true } : {}),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });

  const user =
    effective.user ??
    (!effective.hasExplicitIdentity && profileService !== null
      ? profileService.user
      : undefined);
  const group =
    effective.group ??
    (!effective.hasExplicitIdentity && profileService !== null
      ? profileService.group
      : undefined);

  let identity: DevStandResolvedIdentity;
  try {
    identity = await resolveDevStandIdentity({
      canonicalRepoRoot: input.canonicalCwd,
      driver: input.driver,
      ...(user !== undefined ? { user } : {}),
      ...(group !== undefined ? { group } : {}),
      allowRoot: effective.allowRoot,
    });
  } catch (error) {
    mapDevStandIdentityError(error);
  }

  return {
    identity,
    memoryMb:
      input.memoryMb ?? nodeProfile?.defaults?.memoryMb ?? DEFAULT_QUICK_RUN_MEMORY_MB,
    cpuPercent:
      input.cpuPercent ??
      nodeProfile?.defaults?.cpuPercent ??
      DEFAULT_QUICK_RUN_CPU_PERCENT,
    ...(effective.bunPath !== undefined ? { bunPath: effective.bunPath } : {}),
    ...(effective.preferredBinDirs !== undefined
      ? { preferredBinDirs: effective.preferredBinDirs }
      : {}),
  };
}
