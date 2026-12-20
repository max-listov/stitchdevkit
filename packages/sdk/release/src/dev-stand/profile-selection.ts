import { type DevStandDeclaration, DevStandRunnerRefusal } from './contract.ts';
import {
  DevStandProfileSlugSchema,
  devStandRoleSupportsPlatform,
} from './platform-schemas.ts';
import { dependencyRoleIds } from './role-dependencies.ts';

/**
 * Filter a stand declaration down to roles targeting the host `platform`.
 * Throws `dev-stand-no-roles-for-platform` when zero roles apply on this OS.
 */
export function filterDevStandForPlatform(
  declaration: DevStandDeclaration,
  platform: NodeJS.Platform,
): DevStandDeclaration {
  if (platform !== 'linux' && platform !== 'darwin') {
    return declaration;
  }
  const osRoles = declaration.roles.filter((role) =>
    devStandRoleSupportsPlatform(role, platform),
  );
  if (osRoles.length === 0) {
    throw new DevStandRunnerRefusal(
      'dev-stand-no-roles-for-platform',
      `DEV stand "${declaration.id}" declares no roles for platform "${platform}"`,
    );
  }
  if (osRoles.length === declaration.roles.length) return declaration;
  return { ...declaration, roles: osRoles };
}

/**
 * Select role IDs for an OS-filtered declaration, applying optional `--profile <slug>`
 * (including transitive dependencies on the current OS) and optional explicit role list.
 */
export function selectDevStandRoleIdsForProfile(input: {
  readonly osDeclaration: DevStandDeclaration;
  readonly profile?: string;
  readonly roles?: readonly string[];
}): string[] {
  const { osDeclaration, profile, roles } = input;
  const byId = new Map(osDeclaration.roles.map((role) => [role.id, role]));

  let scopeIds: string[];
  if (profile === undefined) {
    scopeIds = osDeclaration.roles.map((role) => role.id);
  } else {
    const parsedProfile = DevStandProfileSlugSchema.safeParse(profile);
    if (!parsedProfile.success) {
      throw new DevStandRunnerRefusal(
        'dev-stand-args-invalid',
        `--profile must be a lowercase slug matching /^[a-z0-9][a-z0-9._-]{0,63}$/: ${profile}`,
      );
    }
    const declaredProfiles = [
      ...new Set(osDeclaration.roles.flatMap((role) => role.profiles ?? [])),
    ].sort();
    const directMatches = osDeclaration.roles.filter((role) =>
      role.profiles?.includes(profile),
    );
    if (directMatches.length === 0) {
      const available =
        declaredProfiles.length > 0 ? declaredProfiles.join(', ') : '(none)';
      throw new DevStandRunnerRefusal(
        'dev-stand-unknown-profile',
        `unknown profile "${profile}" in stand "${osDeclaration.id}" (available on this platform: ${available})`,
      );
    }
    const closure = new Set<string>();
    const queue = directMatches.map((role) => role.id);
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined || closure.has(current)) continue;
      closure.add(current);
      const role = byId.get(current);
      if (role === undefined) continue;
      for (const depId of dependencyRoleIds(role)) {
        if (byId.has(depId) && !closure.has(depId)) {
          queue.push(depId);
        }
      }
    }
    scopeIds = osDeclaration.roles
      .filter((role) => closure.has(role.id))
      .map((role) => role.id);
  }

  if (roles === undefined || roles.length === 0) {
    return scopeIds;
  }
  const scopeSet = new Set(scopeIds);
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const roleId of roles) {
    if (!byId.has(roleId)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-unknown-role',
        `unknown role "${roleId}" in stand "${osDeclaration.id}" (declared on this platform: ${osDeclaration.roles.map((role) => role.id).join(', ')})`,
      );
    }
    if (!scopeSet.has(roleId)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-unknown-role',
        `role "${roleId}" is not part of profile "${profile}" in stand "${osDeclaration.id}" (profile roles: ${scopeIds.join(', ')})`,
      );
    }
    if (!seen.has(roleId)) {
      seen.add(roleId);
      selected.push(roleId);
    }
  }
  return selected;
}

/** Narrow an OS-filtered declaration to a specific selected role subset (for view/explain/graph). */
export function narrowDevStandDeclarationRoles(
  osDeclaration: DevStandDeclaration,
  selectedRoleIds: readonly string[],
): DevStandDeclaration {
  const selected = new Set(selectedRoleIds);
  const roles = osDeclaration.roles.filter((role) => selected.has(role.id));
  if (roles.length === osDeclaration.roles.length) return osDeclaration;
  return { ...osDeclaration, roles };
}
