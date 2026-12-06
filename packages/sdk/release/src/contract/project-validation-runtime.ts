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
      if (target.kind === 'pm2' && !processNames.has(target.processName)) {
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeManifest', 'targets', index, 'processName'],
          message: `runtime PM2 target references unknown process: ${target.processName}`,
        });
      }
      if (target.kind === 'systemd') {
        if (systemdTargetUnits.has(target.unit)) {
          ctx.addIssue({
            code: 'custom',
            path: ['runtimeManifest', 'targets', index, 'unit'],
            message: `runtime systemd unit must be unique: ${target.unit}`,
          });
        }
        systemdTargetUnits.add(target.unit);
        if (!systemdBindings) {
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
      /*
       * The catalog is the node's inventory of what it owns, and a deployment
       * under PM2 is owned. This used to demand that *every* target be
       * systemd, which was the older design where the adapter was a property
       * of the whole host — and `host-apps/operator.ts` says in its own words that the
       * design moved: "A deployment's adapter follows its own target instead",
       * observed through a bounded, catalog-authorized observer asked about
       * one declared process name. Discovery is still refused; declaring a
       * target is not discovery.
       *
       * The check outlived the design it belonged to, and three consumers in
       * one day each wrote the refusal down as a principle — one of them
       * quoting this very message — while the operator surface had already
       * been built to project a PM2 row beside the systemd ones, with an
       * honest `unsupported` for every proof only a cgroup can give.
       *
       * A systemd target still owes its operator metadata, because the
       * surface reads it. Anything that is neither is refused by name rather
       * than admitted into an inventory nothing can answer for.
       */
      const inadmissible = project.runtimeManifest.targets.filter((target) =>
        target.kind === 'systemd'
          ? target.operator === undefined
          : target.kind !== 'pm2' && target.kind !== 'static',
      );
      if (inadmissible.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['runtimeManifest', 'targets'],
          message: `host-apps-target-not-admissible: ${inadmissible.map((target) => `${target.id} (${target.kind})`).join(', ')} — a systemd target needs operator metadata, a pm2 target is observed through the node's bounded adapter, a static target by the release its pointer names, and no other kind is admitted`,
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
