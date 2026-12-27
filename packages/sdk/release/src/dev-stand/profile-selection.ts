import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
} from './contract.ts';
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

/** The named roles and every role of this OS they depend on, in the order of the declaration. */
export function withDependencies(
  osDeclaration: DevStandDeclaration,
  roleIds: readonly string[],
): string[] {
  const byId = new Map(osDeclaration.roles.map((role) => [role.id, role]));
  const closure = new Set<string>();
  const queue = [...roleIds];
  while (queue.length > 0) {
    const current = queue.shift();
    const role = current === undefined ? undefined : byId.get(current);
    if (role === undefined || closure.has(role.id)) continue;
    closure.add(role.id);
    queue.push(...dependencyRoleIds(role));
  }
  return osDeclaration.roles.filter(({ id }) => closure.has(id)).map(({ id }) => id);
}

/**
 * The roles `remove` takes away: all of them, the named ones, or the ones that carry the profile.
 * What a profile shares with others by dependency stays, because it is not of that profile alone.
 */
export function selectDevStandRolesToRemove(input: {
  readonly osDeclaration: DevStandDeclaration;
  readonly profile?: string;
  readonly roles?: readonly string[];
}): Set<string> {
  const { osDeclaration, profile } = input;
  const inScope = new Set(selectDevStandRoleIdsForProfile(input));
  const named = (input.roles ?? []).length > 0;
  return new Set(
    osDeclaration.roles
      .filter(({ id }) => inScope.has(id))
      .filter(
        (role) => named || profile === undefined || role.profiles?.includes(profile),
      )
      .map(({ id }) => id),
  );
}

/** A role that stays and is installed keeps what it depends on: without it, it could not start. */
export async function refuseRemovingWhatOthersNeed(input: {
  readonly osDeclaration: DevStandDeclaration;
  readonly removed: ReadonlySet<string>;
  readonly installed: (role: DevStandRole) => Promise<boolean>;
}): Promise<void> {
  for (const role of input.osDeclaration.roles) {
    if (input.removed.has(role.id)) continue;
    const needed = dependencyRoleIds(role).filter((id) => input.removed.has(id));
    if (needed.length === 0 || !(await input.installed(role))) continue;
    throw new DevStandRunnerRefusal(
      'dev-stand-dependency-refused',
      `role "${role.id}" of stand "${input.osDeclaration.id}" is installed and depends on ${needed.map((id) => `"${id}"`).join(', ')}; remove it as well`,
    );
  }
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
    scopeIds = withDependencies(
      osDeclaration,
      directMatches.map((role) => role.id),
    );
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
