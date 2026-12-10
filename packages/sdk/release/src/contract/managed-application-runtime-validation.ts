import {
  managedApplicationGates,
  roleAllowedGateIds,
} from './managed-application-gates.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';

type ManagedApplicationRuntime = NonNullable<
  ReleaseProjectBase['managedApplicationRuntime']
>;

function validateManagedApplicationCommands(
  project: ReleaseProjectBase,
  declaration: ManagedApplicationRuntime,
  context: ProjectIssueSink,
): void {
  /* The application's own gates run in every component model, so a project that lost one would
   * release green without it. */
  for (const gate of managedApplicationGates(declaration)) {
    if (!project.componentCommands?.gates[gate.id]) {
      context.addIssue({
        code: 'custom',
        path: ['componentCommands', 'gates'],
        message: `managed-application-runtime gate is required: ${gate.id}`,
      });
    }
  }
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
      const allowedGates = new Set(roleAllowedGateIds(role.id));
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
  if (!declaration) {
    /* Components of roles nobody declares would describe nothing; refused, never dropped. */
    if (project.managedApplicationComponents)
      context.addIssue({
        code: 'custom',
        path: ['managedApplicationComponents'],
        message:
          'managed-application-components-without-runtime: managedApplicationComponents describe the roles of a managed application, and this project declares none (managedApplicationRuntime); remove managedApplicationComponents or declare the application',
      });
    return;
  }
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
    runtimeTarget.kind !== 'systemd' ||
    !declaredSystemdBinding ||
    declaredSystemdBinding.unit !== runtimeTarget.unit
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
