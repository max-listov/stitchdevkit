import type { z } from 'zod';
import type { ReleaseProjectBaseSchema } from './project-schema.ts';
import type { ProjectIssueSink } from './project-validation-types.ts';

type ReleaseProjectBase = z.infer<typeof ReleaseProjectBaseSchema>;

type ManagedApplicationRuntime = NonNullable<
  ReleaseProjectBase['managedApplicationRuntime']
>;

function validateManagedApplicationCommands(
  project: ReleaseProjectBase,
  declaration: ManagedApplicationRuntime,
  context: ProjectIssueSink,
): void {
  const perRole = project.managedApplicationComponents;
  if (perRole) {
    if (declaration.roles.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['managedApplicationComponents', 'roles'],
        message: 'managed-application-runtime per-role components require declared roles',
      });
      return;
    }
    const declaredRoleIds = new Set(declaration.roles.map((role) => role.id));
    const seenRoleIds = new Set<string>();
    for (const [index, role] of perRole.roles.entries()) {
      const duplicatedRole = seenRoleIds.has(role.id);
      if (duplicatedRole) {
        context.addIssue({
          code: 'custom',
          path: ['managedApplicationComponents', 'roles', index, 'id'],
          message: `managed-application-runtime per-role component id is duplicated: ${role.id}`,
        });
      }
      seenRoleIds.add(role.id);
      if (!declaredRoleIds.has(role.id)) {
        context.addIssue({
          code: 'custom',
          path: ['managedApplicationComponents', 'roles', index, 'id'],
          message: `managed-application-runtime per-role component references unknown role: ${role.id}`,
        });
        continue;
      }
      if (duplicatedRole) continue;
      const allowedGates = new Set([`${role.id}-check`, `${role.id}-test`]);
      const seenGates = new Set<string>();
      for (const gate of role.gates) {
        if (!allowedGates.has(gate)) {
          context.addIssue({
            code: 'custom',
            path: ['managedApplicationComponents', 'roles', index, 'gates'],
            message: `managed-application-runtime per-role gate ${gate} does not belong to role ${role.id}`,
          });
          continue;
        }
        if (seenGates.has(gate)) {
          context.addIssue({
            code: 'custom',
            path: ['managedApplicationComponents', 'roles', index, 'gates'],
            message: `managed-application-runtime per-role gate is duplicated for ${role.id}: ${gate}`,
          });
          continue;
        }
        seenGates.add(gate);
        if (!project.componentCommands?.gates[gate]) {
          context.addIssue({
            code: 'custom',
            path: ['componentCommands', 'gates'],
            message: `managed-application-runtime gate is required: ${gate}`,
          });
        }
      }
      if (!project.componentCommands?.builds[`${role.id}-build`]) {
        context.addIssue({
          code: 'custom',
          path: ['componentCommands', 'builds'],
          message: `managed-application-runtime build is required: ${role.id}-build`,
        });
      }
    }
    for (const declaredRoleId of declaredRoleIds) {
      if (!seenRoleIds.has(declaredRoleId)) {
        context.addIssue({
          code: 'custom',
          path: ['managedApplicationComponents', 'roles'],
          message: `managed-application-runtime per-role component is missing for role: ${declaredRoleId}`,
        });
      }
    }
    return;
  }
  const prefix = declaration.componentId;
  const requiredGates = [
    `${prefix}-check`,
    ...(declaration.scripts.lifecycle !== undefined ? [`${prefix}-lifecycle`] : []),
    `${prefix}-test`,
  ];
  for (const gate of requiredGates) {
    if (!project.componentCommands?.gates[gate]) {
      context.addIssue({
        code: 'custom',
        path: ['componentCommands', 'gates'],
        message: `managed-application-runtime gate is required: ${gate}`,
      });
    }
  }
  if (!project.componentCommands?.builds[`${prefix}-build`]) {
    context.addIssue({
      code: 'custom',
      path: ['componentCommands', 'builds'],
      message: `managed-application-runtime build is required: ${prefix}-build`,
    });
  }
}

export function validateManagedApplicationRuntimeProject(
  project: ReleaseProjectBase,
  context: ProjectIssueSink,
): void {
  const declaration = project.managedApplicationRuntime;
  if (!declaration) return;
  const runtimeTarget = project.runtimeManifest?.targets.find(
    (target) => target.id === declaration.runtime.targetId,
  );
  const declaredSystemdBinding =
    project.processSupervisor.runtimeBindings?.kind === 'systemd'
      ? project.processSupervisor.runtimeBindings.processes[declaration.processName]
      : undefined;
  if (!project.runtimeManifest || !project.observation?.enabled) {
    context.addIssue({
      code: 'custom',
      path: ['managedApplicationRuntime'],
      message:
        'managed-application-runtime requires an observed production runtime manifest',
    });
  }
  if (!runtimeTarget) {
    context.addIssue({
      code: 'custom',
      path: ['managedApplicationRuntime', 'runtime', 'targetId'],
      message: 'managed-application-runtime runtime target is not declared',
    });
  } else if (
    declaration.runtime.mode === 'pm2' &&
    (runtimeTarget.kind !== 'pm2' ||
      runtimeTarget.processName !== declaration.runtime.processName)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['managedApplicationRuntime', 'runtime'],
      message: 'pm2 must bind the exact declared PM2 target',
    });
  } else if (
    declaration.runtime.mode === 'systemd' &&
    (runtimeTarget.kind !== 'systemd' ||
      !declaredSystemdBinding ||
      declaredSystemdBinding.unit !== runtimeTarget.unit)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['managedApplicationRuntime', 'runtime'],
      message: 'systemd must bind the exact declared process and systemd target',
    });
  }
  const releaseProcess = project.processes.find(
    (process) => process.name === declaration.processName,
  );
  if (
    !releaseProcess ||
    releaseProcess.cwd !== declaration.packageRoot ||
    releaseProcess.executable !== declaration.entrypoint ||
    declaration.artifactPaths.some(
      (artifactPath) => !releaseProcess.outputs.includes(artifactPath),
    )
  ) {
    context.addIssue({
      code: 'custom',
      path: ['managedApplicationRuntime'],
      message:
        'managed-application-runtime passport must bind one exact release process and its artifacts',
    });
  }
  validateManagedApplicationCommands(project, declaration, context);
}
