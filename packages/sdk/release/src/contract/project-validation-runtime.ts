import { validateManagedApplicationRuntimeProject } from './managed-application-runtime-validation.ts';
import { declaredProcessNames } from './project-validation-processes.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';
import { STATIC_SUPERVISOR_ID } from './static-site-contract.ts';

/** The systemd binding of each process, when the supervisor runs them under systemd. */
function systemdBindingsOf(project: ReleaseProjectBase) {
  return project.processSupervisor.runtimeBindings?.kind === 'systemd'
    ? project.processSupervisor.runtimeBindings.processes
    : null;
}

/** The runtime manifest's targets name processes and units that exist, each once. */
export function validateRuntimeManifest(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const processNames = declaredProcessNames(project);
  const systemdBindings = systemdBindingsOf(project);
  const runtimeBindings = project.processSupervisor.runtimeBindings;
  const scheduleUnits = new Set(
    Object.values(runtimeBindings?.schedules ?? {}).map((binding) => binding.unit),
  );
  if (project.runtimeManifest) {
    if (!project.observation?.enabled) {
      ctx.addIssue({
        code: 'custom',
        path: ['runtimeManifest'],
        message: 'runtime manifest requires an enabled release observation identity',
      });
    }
    const targetIds = new Set<string>();
    const systemdTargetUnits = new Set<string>();
    /*
     * Under the static supervisor every target is files. Under a process supervisor, static file
     * targets may sit beside the supervised process targets (for example an API unit and a static
     * SPA bundle switched through `<runtimeRoot>/current` after process readback), while a
     * manifest holding only static targets still belongs to the static supervisor.
     */
    const servesFiles = project.processSupervisor.id === STATIC_SUPERVISOR_ID;
    if (servesFiles) {
      const nonStatic = project.runtimeManifest.targets.filter(
        (target) => target.kind !== 'static',
      );
      if (nonStatic.length > 0)
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeManifest', 'targets'],
          message: `static-supervisor-serves-static-targets: ${nonStatic.map((target) => `${target.id} (${target.kind})`).join(', ')} — under the static supervisor every target is \`static\`; a target that runs belongs to a project with the supervisor that runs it`,
        });
    } else if (
      project.runtimeManifest.targets.length > 0 &&
      project.runtimeManifest.targets.every((target) => target.kind === 'static')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['runtimeManifest', 'targets'],
        message: `static-target-needs-static-supervisor: ${project.runtimeManifest.targets.map((target) => target.id).join(', ')} — a \`static\` target is served by the node and started by nobody, so a project with only \`static\` targets declares the static supervisor and no process`,
      });
    }
    for (const [index, target] of project.runtimeManifest.targets.entries()) {
      if (targetIds.has(target.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeManifest', 'targets', index, 'id'],
          message: `runtime target id must be unique: ${target.id}`,
        });
      }
      targetIds.add(target.id);
      if (target.kind === 'systemd') {
        if (systemdTargetUnits.has(target.unit)) {
          ctx.addIssue({
            code: 'custom',
            path: ['runtimeManifest', 'targets', index, 'unit'],
            message: `runtime systemd unit must be unique: ${target.unit}`,
          });
        }
        systemdTargetUnits.add(target.unit);
        /*
         * A scheduled target names either a scheduled role of the supervisor, which the engine
         * installs, or a process binding, whose unit and timer the operator keeps.
         */
        if (scheduleUnits.has(target.unit)) {
          if (target.lifecycle !== 'scheduled')
            ctx.addIssue({
              code: 'custom',
              path: ['runtimeManifest', 'targets', index, 'lifecycle'],
              message: `scheduled-role-target-not-scheduled: ${target.id} names ${target.unit}, a scheduled role, so its lifecycle is 'scheduled'`,
            });
        } else if (!systemdBindings) {
          ctx.addIssue({
            code: 'custom',
            path: ['runtimeManifest', 'targets', index, 'unit'],
            message: `runtime systemd target has no process binding: ${target.unit}`,
          });
        } else {
          const owners = Object.entries(systemdBindings).filter(
            ([, binding]) => binding.unit === target.unit,
          );
          if (owners.length !== 1) {
            ctx.addIssue({
              code: 'custom',
              path: ['runtimeManifest', 'targets', index, 'unit'],
              message:
                owners.length === 0
                  ? `runtime systemd target has no process binding: ${target.unit}`
                  : `runtime systemd target has multiple process bindings: ${target.unit}`,
            });
          }
        }
      }
    }
    if (systemdBindings) {
      for (const [processName, binding] of Object.entries(systemdBindings)) {
        if (!processNames.has(processName)) {
          ctx.addIssue({
            code: 'custom',
            path: ['processSupervisor', 'runtimeBindings', 'processes'],
            message: `systemd binding references unknown process: ${processName}`,
          });
        }
        if (!systemdTargetUnits.has(binding.unit)) {
          ctx.addIssue({
            code: 'custom',
            path: ['runtimeManifest', 'targets'],
            message: `systemd process binding has no runtime target: ${processName} -> ${binding.unit}`,
          });
        }
      }
    }
  }
  for (const unit of scheduleUnits)
    if (
      !project.runtimeManifest?.targets.some(
        (target) => target.kind === 'systemd' && target.unit === unit,
      )
    )
      ctx.addIssue({
        code: 'custom',
        path: ['runtimeManifest', 'targets'],
        message: `scheduled-role-without-target: ${unit} is a scheduled role of the systemd supervisor and no runtime target names it`,
      });
  validateManagedApplicationRuntimeProject(project, ctx);
}

/** A project that hosts apps declares a manifest every target of which the node can answer for. */
export function validateHostApps(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const systemdBindings = systemdBindingsOf(project);
  if (project.hostApps?.enabled) {
    if (!project.runtimeManifest) {
      ctx.addIssue({
        code: 'custom',
        path: ['hostApps'],
        message: 'host apps requires a production runtime manifest',
      });
    } else {
      const inadmissible = project.runtimeManifest.targets.filter((target) =>
        target.kind === 'systemd'
          ? target.operator === undefined
          : target.kind !== 'static',
      );
      if (inadmissible.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeManifest', 'targets'],
          message: `host-apps-target-not-admissible: ${inadmissible.map((target) => `${target.id} (${target.kind})`).join(', ')} — a systemd target needs operator metadata, a static target is observed by the release its pointer names, and no other kind is admitted`,
        });
      }
    }
    if (
      project.runtimeManifest?.targets.some(
        (target) =>
          target.kind === 'systemd' &&
          target.lifecycle === 'continuous' &&
          target.operator?.boot === undefined &&
          !Object.values(systemdBindings ?? {}).some(
            (binding) => binding.unit === target.unit && binding.boot !== undefined,
          ),
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['runtimeManifest', 'targets'],
        message:
          'host apps requires exact boot binding on every continuous systemd target',
      });
    }
  }
}

/** Database maintenance names real processes, each once. */
export function validateDatabaseMaintenance(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const processNames = declaredProcessNames(project);
  if (project.database?.maintenance) {
    const maintenanceProcesses = new Set<string>();
    if (project.database.maintenance.processes.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['database', 'maintenance', 'processes'],
        message: 'database maintenance must declare at least one process',
      });
    }
    for (const [index, process] of project.database.maintenance.processes.entries()) {
      if (!processNames.has(process)) {
        ctx.addIssue({
          code: 'custom',
          path: ['database', 'maintenance', 'processes', index],
          message: `database maintenance references unknown process: ${process}`,
        });
      }
      if (maintenanceProcesses.has(process)) {
        ctx.addIssue({
          code: 'custom',
          path: ['database', 'maintenance', 'processes', index],
          message: `database maintenance process must be unique: ${process}`,
        });
      }
      maintenanceProcesses.add(process);
    }
  }
}
