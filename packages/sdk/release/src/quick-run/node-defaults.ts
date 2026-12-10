import path from 'node:path';
import { DevStandRunnerRefusal, formatDevStandZodIssues } from '../dev-stand/contract.ts';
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
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import {
  NODE_PROFILE_FILE,
  type NodeProfile,
  NodeProfileSchema,
} from '../node/policy/node-profile-contract.ts';
import {
  DEFAULT_QUICK_RUN_CPU_PERCENT,
  DEFAULT_QUICK_RUN_MEMORY_MB,
  QuickRunRefusal,
} from './contract.ts';

/** Merged node defaults and CLI overrides resolved for a quick-run start. */
export interface ResolvedQuickRunDefaults {
  identity: DevStandResolvedIdentity;
  memoryMb: number;
  cpuPercent: number;
  bunPath?: string;
  preferredBinDirs?: readonly string[];
}

/**
 * Read `<policyDir>/node-profile.json` fail-closed with `O_RDONLY | O_NOFOLLOW` and strict UTF-8.
 * Absent returns `null`; symlinks, unreadable files, or schema errors throw `quick-run-policy-refused`.
 */
async function readQuickRunNodeProfile(policyDir: string): Promise<NodeProfile | null> {
  const filePath = path.join(policyDir, NODE_PROFILE_FILE);
  const read = await readBoundedRegularFileNoFollow(filePath);
  if (read.status === 'absent') return null;
  if (read.status === 'refused') {
    throw new QuickRunRefusal(
      'quick-run-policy-refused',
      `${filePath} cannot be read safely: ${read.detail}`,
    );
  }
  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch (error) {
    throw new QuickRunRefusal(
      'quick-run-policy-refused',
      `${filePath} is not valid UTF-8`,
      {
        cause: error,
      },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new QuickRunRefusal(
      'quick-run-policy-refused',
      `${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const parsed = NodeProfileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new QuickRunRefusal(
      'quick-run-policy-refused',
      `${filePath} is not a valid node-profile/v1 document: ${formatDevStandZodIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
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
 * `dev-stand-defaults.json`, and `node-profile.json`, refusing root by default.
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
    hostDefaults = await readDevStandHostDefaults(input.driver.policyDir);
  } catch (error) {
    mapDevStandIdentityError(error);
  }
  const nodeProfile = await readQuickRunNodeProfile(input.driver.policyDir);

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
