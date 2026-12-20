import { applicationBundleOf } from '../contract/macos-application.ts';
import { isReservedInfrastructureName } from '../contract/reserved-names.ts';
import type { DevStandRole } from './contract.ts';
import {
  effectiveDevStandRolePlatforms,
  isDarwinOnlyDevStandRole,
  isLinuxOnlyDevStandRole,
} from './platform-schemas.ts';
import { dependencyRoleIds } from './role-dependencies.ts';

const BARE_UNIT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SERVICE_UNIT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}\.service$/;

/** Validate explicit unit syntax (accepts `<slug>.service` or bare `<slug>` for darwin-only). */
export function validateExplicitRoleUnitSyntax(value: string): string | null {
  if (value.includes('@')) {
    return 'systemd template units (@.service) are not permitted';
  }
  if (value.includes('..')) {
    return 'unit must not contain ".."';
  }
  if (!SERVICE_UNIT_PATTERN.test(value) && !BARE_UNIT_PATTERN.test(value)) {
    return 'unit must be a lowercase unit name matching /^[a-z0-9][a-z0-9._-]*(?:\\.service)?$/';
  }
  if (
    isReservedInfrastructureName(value) ||
    isReservedInfrastructureName(value.endsWith('.service') ? value : `${value}.service`)
  ) {
    return `unit "${value}" uses a reserved infrastructure prefix`;
  }
  return null;
}

type ValidationIssue = { path: (string | number)[]; message: string };

/**
 * Cross-platform, profile, `.app` whitespace, `memoryPause`, `processType`, bare `unit`,
 * and `dependsOn` closure validation run inside `DevStandDeclarationSchema.superRefine`.
 */
export function platformAndProfileIssues(
  standId: string,
  roles: readonly DevStandRole[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const byId = new Map(roles.map((role) => [role.id, role]));
  const seenDarwinLabels = new Set<string>();

  for (const [index, role] of roles.entries()) {
    const darwinOnly = isDarwinOnlyDevStandRole(role);
    const linuxOnly = isLinuxOnlyDevStandRole(role);

    if (role.processType !== undefined && linuxOnly) {
      issues.push({
        path: ['roles', index, 'processType'],
        message: `role "${role.id}" declares processType, which is macOS launchd-only and cannot be set on a linux-only role`,
      });
    }
    if (role.memoryPause === undefined && !darwinOnly) {
      issues.push({
        path: ['roles', index, 'memoryPause'],
        message: `role "${role.id}" requires memoryPause because it targets Linux (memoryPause is optional only when platforms is strictly ['darwin'])`,
      });
    }
    if (/\s/.test(role.command.executable)) {
      if (applicationBundleOf(role.command.executable) === null || !darwinOnly) {
        issues.push({
          path: ['roles', index, 'command', 'executable'],
          message:
            'executable with whitespace is only permitted for a macOS .app bundle executable on a role with platforms: ["darwin"]',
        });
      }
    }
    const resolvedUnit = role.unit ?? `${standId}-${role.id}-dev.service`;
    if (!darwinOnly && !SERVICE_UNIT_PATTERN.test(resolvedUnit)) {
      issues.push({
        path: ['roles', index, 'unit'],
        message: `unit "${resolvedUnit}" must end with ".service" for roles that can run on Linux`,
      });
    }
    if (effectiveDevStandRolePlatforms(role).includes('darwin')) {
      const stem = resolvedUnit.endsWith('.service')
        ? resolvedUnit.slice(0, -'.service'.length)
        : resolvedUnit;
      if (seenDarwinLabels.has(stem)) {
        issues.push({
          path: ['roles', index, 'unit'],
          message: `duplicate resolved macOS launchd label for "${stem}"`,
        });
      } else {
        seenDarwinLabels.add(stem);
      }
    }

    const rolePlatforms = new Set(effectiveDevStandRolePlatforms(role));
    const roleProfiles = role.profiles !== undefined ? new Set(role.profiles) : null;
    for (const [depIndex, depId] of dependencyRoleIds(role).entries()) {
      const target = byId.get(depId);
      if (target === undefined) continue;
      const targetPlatforms = new Set(effectiveDevStandRolePlatforms(target));
      for (const platform of rolePlatforms) {
        if (!targetPlatforms.has(platform)) {
          issues.push({
            path: ['roles', index, 'dependsOn', depIndex],
            message: `role "${role.id}" targets platform "${platform}", but dependency "${target.id}" does not support "${platform}"`,
          });
        }
      }
      if (target.profiles !== undefined) {
        const targetProfiles = new Set(target.profiles);
        if (roleProfiles === null) {
          issues.push({
            path: ['roles', index, 'dependsOn', depIndex],
            message: `shared role "${role.id}" (no profiles) cannot depend on profile-scoped role "${target.id}" (${target.profiles.join(', ')})`,
          });
        } else {
          for (const profile of roleProfiles) {
            if (!targetProfiles.has(profile)) {
              issues.push({
                path: ['roles', index, 'dependsOn', depIndex],
                message: `role "${role.id}" belongs to profile "${profile}", but dependency "${target.id}" does not belong to "${profile}"`,
              });
            }
          }
        }
      }
    }
  }
  return issues;
}
