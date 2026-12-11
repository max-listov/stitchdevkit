import { z } from 'zod';
import { absolutePath } from '../../../../src/absolute-path.ts';
import { type HostAppsProfile, HostAppsProfileSchema } from '../profile.ts';

/** Exact 0.309.x supervisor enum accepted in legacy profiles before PM2 removal. */
const LegacyPm2SupervisorSchema = z.enum(['systemd', 'pm2']);

/** Exact 0.309.x PM2 observation scope entry shape. */
const LegacyPm2ManagerScopeSchema = z.strictObject({
  managerScope: absolutePath('PM2_HOME must be absolute'),
  osUid: z.number().int().nonnegative(),
});

/** Exact removed 0.309.x PM2 fields permitted during one-way upgrade migration. */
const LegacyPm2FieldsSchema = z.strictObject({
  adapters: z.array(LegacyPm2SupervisorSchema).min(1).optional(),
  pm2Command: absolutePath('pm2 command must be an absolute path').optional(),
  observedPm2Scopes: z.array(LegacyPm2ManagerScopeSchema).min(1).max(8).optional(),
});

type LegacyPm2ProfileMigration =
  | {
      migrated: true;
      profile: HostAppsProfile;
      changes: string[];
    }
  | {
      migrated: false;
      validationError?: z.ZodError;
    };

/**
 * One-way bounded migration for `<= 0.309.x` `profile.json` files during `apps-install`.
 *
 * - On macOS (`darwin`): `0.309.x` only accepted `mode: "pm2"` (plus optional `adapters`,
 *   `pm2Command`, and `observedScopes.pm2`), whereas `0.310+` only accepts `mode: "launchd"`.
 *   Migrates `mode: "pm2" -> "launchd"` and strips those exact validated legacy fields.
 * - On Linux (`platform !== "darwin"`): `0.309.x` hosts with `mode: "systemd"` also carried
 *   `adapters`, `pm2Command`, and `observedScopes.pm2`. Strips those exact validated legacy
 *   fields while keeping `mode: "systemd"`, and STILL refuses `mode: "pm2"` on Linux.
 *
 * Fail-closed boundaries:
 * - validates every removed legacy field against its exact `0.309.x` schema before stripping it;
 * - refuses Darwin `mode: "launchd"` profiles carrying stray legacy fields;
 * - preserves every other key untouched so unknown fields, removed non-PM2 keys, or corrupt
 *   sections still fail `HostAppsProfileSchema`.
 */
export function migrateLegacyPm2Profile(input: {
  platform: NodeJS.Platform;
  current: unknown;
}): LegacyPm2ProfileMigration {
  const record = z.record(z.string(), z.unknown()).safeParse(input.current);
  if (!record.success) return { migrated: false };

  const source = record.data;
  const isLegacyDarwin = input.platform === 'darwin' && source.mode === 'pm2';
  const isLegacyLinux = input.platform !== 'darwin' && source.mode === 'systemd';
  if (!isLegacyDarwin && !isLegacyLinux) return { migrated: false };

  const legacyFields: Record<string, unknown> = {};
  const changes: string[] = [];
  if (isLegacyDarwin) changes.push('mode: pm2 -> launchd');

  if (Object.hasOwn(source, 'adapters')) {
    legacyFields.adapters = source.adapters;
    changes.push('dropped adapters');
  }
  if (Object.hasOwn(source, 'pm2Command')) {
    legacyFields.pm2Command = source.pm2Command;
    changes.push('dropped pm2Command');
  }

  let nextObservedScopes: unknown;
  let replaceObservedScopes = false;
  if (Object.hasOwn(source, 'observedScopes')) {
    const observed = z.record(z.string(), z.unknown()).safeParse(source.observedScopes);
    if (!observed.success) return { migrated: false };
    if (Object.hasOwn(observed.data, 'pm2')) {
      legacyFields.observedPm2Scopes = observed.data.pm2;
      changes.push('dropped observedScopes.pm2');
      const { pm2: _droppedPm2Scope, ...remainingScopes } = observed.data;
      replaceObservedScopes = true;
      nextObservedScopes =
        Object.keys(remainingScopes).length > 0 ? remainingScopes : undefined;
    }
  }

  if (changes.length === 0) return { migrated: false };
  if (!LegacyPm2FieldsSchema.safeParse(legacyFields).success) {
    return { migrated: false };
  }

  const {
    adapters: _droppedAdapters,
    pm2Command: _droppedPm2Command,
    observedScopes: existingObservedScopes,
    ...rest
  } = source;

  const candidate: Record<string, unknown> = {
    ...rest,
    mode: isLegacyDarwin ? 'launchd' : 'systemd',
  };
  if (replaceObservedScopes) {
    if (nextObservedScopes !== undefined) candidate.observedScopes = nextObservedScopes;
  } else if (Object.hasOwn(source, 'observedScopes')) {
    candidate.observedScopes = existingObservedScopes;
  }

  const parsed = HostAppsProfileSchema.safeParse(candidate);
  if (!parsed.success) return { migrated: false, validationError: parsed.error };

  return {
    migrated: true,
    profile: parsed.data,
    changes,
  };
}
