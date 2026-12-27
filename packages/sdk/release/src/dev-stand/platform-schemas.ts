import { LaunchdPlistConfigSchema } from 'stitchkit/service-host';
import { z } from 'zod';
import { PROCESS_NAME_LIMIT } from '../../../src/process-names.ts';

const PROFILE_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Host operating system platform supported by a `devkit.dev.ts` role. */
export const DevStandPlatformSchema = z.enum(['linux', 'darwin']);
export type DevStandPlatform = z.infer<typeof DevStandPlatformSchema>;

/** Boot auto-start policy for a DEV stand role (`auto` starts at boot/login; `manual` does not). */
export const DevStandBootPolicySchema = z.enum(['auto', 'manual']);
export type DevStandBootPolicy = z.infer<typeof DevStandBootPolicySchema>;

/** Deployment environment recorded in DEV stand ownership and `HostAppRow` identity. */
export const DevStandDeploymentEnvironmentSchema = z.enum(['development', 'local']);
export type DevStandDeploymentEnvironment = z.infer<
  typeof DevStandDeploymentEnvironmentSchema
>;

/** The name macOS shows for the processes of a role, when its unit is too long to be one. */
export const DevStandProcessNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]*$/u)
  .max(PROCESS_NAME_LIMIT);

/** Optional macOS `launchd` `ProcessType` supported on darwin DEV stand roles. */
export const DevStandProcessTypeSchema = LaunchdPlistConfigSchema.shape.processType;

/** Profile slug used on `role.profiles` and `--profile <name>`. */
export const DevStandProfileSlugSchema = z
  .string()
  .regex(
    PROFILE_SLUG_PATTERN,
    'profile must be a lowercase slug matching /^[a-z0-9][a-z0-9._-]{0,63}$/',
  );

/** Unique non-empty platform list (`['linux']`, `['darwin']`, or both). */
export const DevStandPlatformsListSchema = z
  .array(DevStandPlatformSchema)
  .min(1)
  .max(2)
  .refine((items) => new Set(items).size === items.length, {
    error: 'platforms must not contain duplicate entries',
  });

/** Unique non-empty profile slug list for a DEV stand role. */
export const DevStandProfilesListSchema = z
  .array(DevStandProfileSlugSchema)
  .min(1)
  .max(16)
  .refine((items) => new Set(items).size === items.length, {
    error: 'profiles must not contain duplicate entries',
  });

/** Strict single-line loopback HTTP URL (`127.0.0.1`, `localhost`, or `[::1]`) without credentials. */
export const LoopbackReadinessUrlSchema = z
  .url()
  .refine((value) => !/[\0\r\n]/.test(value), 'readiness.url must be single-line')
  .refine((value) => {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '[::1]') &&
      parsed.username === '' &&
      parsed.password === ''
    );
  }, 'readiness.url must be loopback HTTP (127.0.0.1, localhost, or [::1]) without credentials');

/** Effective platforms of a role; omitted `platforms` means both Linux and macOS. */
export function effectiveDevStandRolePlatforms(role: {
  readonly platforms?: readonly DevStandPlatform[] | undefined;
}): readonly DevStandPlatform[] {
  return role.platforms ?? ['linux', 'darwin'];
}

/** Whether a role runs exclusively on macOS (`platforms: ['darwin']`). */
export function isDarwinOnlyDevStandRole(role: {
  readonly platforms?: readonly DevStandPlatform[] | undefined;
}): boolean {
  const platforms = effectiveDevStandRolePlatforms(role);
  return platforms.length === 1 && platforms[0] === 'darwin';
}

/** Whether a role runs exclusively on Linux (`platforms: ['linux']`). */
export function isLinuxOnlyDevStandRole(role: {
  readonly platforms?: readonly DevStandPlatform[] | undefined;
}): boolean {
  const platforms = effectiveDevStandRolePlatforms(role);
  return platforms.length === 1 && platforms[0] === 'linux';
}

/** Whether a role targets the given host platform. */
export function devStandRoleSupportsPlatform(
  role: { readonly platforms?: readonly DevStandPlatform[] | undefined },
  platform: NodeJS.Platform,
): boolean {
  if (platform !== 'linux' && platform !== 'darwin') return false;
  return effectiveDevStandRolePlatforms(role).includes(platform);
}
