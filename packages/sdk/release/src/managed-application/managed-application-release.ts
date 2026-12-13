import path from 'node:path';
import type { z } from 'zod';
import type { SystemdSupervisorDriver } from '../adapters/systemd-host-driver.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from '../contract/commands.ts';
import {
  defineReleaseTransitionDeclaration,
  type ReleaseTransitionDeclaration,
} from '../contract/deploy-config.ts';
import { managedApplicationGates } from '../contract/managed-application-gates.ts';
import { refuseNodeFactsInDeclaration } from '../contract/node-facts-in-declaration.ts';
import {
  defineReleaseProject,
  type ReleaseProject,
  type RepositoryReleaseProject,
} from '../contract/project.ts';
import { type ComponentGraph, ComponentGraphSchema } from '../plan/component-plan.ts';
import type { ResolvedApplicationRole } from './application-role.ts';
import { applicationRolePortNames } from './application-role-validation.ts';
import {
  applicationRoles,
  derivedProbes,
  isNonHttpOnlyApplication,
  managedRuntimeDeclaration,
  presetCommand,
  processSupervisor,
  readinessProbeId,
  roleProbeIds,
  runtimeTarget,
} from './managed-application-derivation.ts';
import {
  managedApplicationPartComponents,
  managedApplicationStaticTargets,
  partBuildDependencies,
  partBuildId,
} from './managed-application-parts.ts';
import { buildManagedProcesses } from './managed-application-processes.ts';
import {
  MANAGED_APPLICATION_PROJECT_DEFAULTS,
  type ManagedApplicationProjectShorthand,
  withManagedApplicationProjectDefaults,
} from './managed-application-project-defaults.ts';
import {
  type ManagedApplicationReadinessProbe,
  type ManagedApplicationReleaseDeclaration,
  ManagedApplicationReleaseDeclarationSchema,
} from './managed-application-release-schema.ts';
import {
  hasPerRoleComponents,
  managedApplicationRoleComponents,
} from './managed-application-role-components.ts';
import { applicationGatesWithMergedRoleLimits } from './managed-application-role-gates.ts';
import { createManagedApplicationRuntimeComponentPreset } from './managed-application-runtime-preset.ts';
import { resolveManagedApplicationGraphProbes } from './managed-application-selective-probes.ts';
import {
  applyManagedGateOverrides,
  buildManagedApplicationUniversalGates,
} from './managed-application-universal-gates.ts';

export interface DefineManagedApplicationReleaseInput {
  application: z.input<typeof ManagedApplicationReleaseDeclarationSchema>;
  /** Anything `managed-application-project-defaults.ts` answers may be left out. */
  project: ManagedApplicationProjectShorthand;
  /** Absent means the primary production deployment. */
  observation?: { deploymentId: string; environment: string };
  /** Absent means "derive it from what the role declared", never "there is none". */
  readiness?: ManagedApplicationReadinessProbe;
  systemdDriver?: SystemdSupervisorDriver;
  releaseTransition?: ReleaseTransitionDeclaration;
}

/**
 * A managed application's release as its repository states it. The node it goes to is bound on the
 * release machine and answers its own roots, so the project here is the repository half.
 */
export interface ManagedApplicationRelease {
  declaration: ManagedApplicationReleaseDeclaration;
  project: RepositoryReleaseProject;
  componentGraph: ComponentGraph;
  releaseTransition?: ReleaseTransitionDeclaration;
}

/** A managed application's release bound to its node: what the node and the deploy run. */
export type BoundManagedApplicationRelease = Omit<
  ManagedApplicationRelease,
  'project'
> & {
  project: ReleaseProject;
};

function resolveManagedApplicationObservation(
  input: DefineManagedApplicationReleaseInput,
): { deploymentId: string; environment: string } {
  const deployment = input.project.deployment;
  if (input.observation && deployment) {
    if (
      input.observation.deploymentId !== deployment.deploymentId ||
      input.observation.environment !== deployment.environment
    ) {
      throw new Error(
        `Managed application observation (${input.observation.deploymentId}/${input.observation.environment}) disagrees with project.deployment (${deployment.deploymentId}/${deployment.environment})`,
      );
    }
    return input.observation;
  }
  if (deployment) {
    return {
      deploymentId: deployment.deploymentId,
      environment: deployment.environment,
    };
  }
  return input.observation ?? MANAGED_APPLICATION_PROJECT_DEFAULTS.observation;
}

interface ManagedComponentCommandSet {
  gates: Record<string, ReleaseGateCommand>;
  builds: Record<string, ReleaseBuildCommand>;
}

/**
 * Assemble project component commands from the exact components present in `componentGraph`.
 * Per-role components replace the application's one build with a build per role, so the preset's
 * build is omitted whenever `roleCommands` is non-null; the application's gates are not replaced
 * and run once per release as universal gates (`managedApplicationGates`).
 */
function buildManagedComponentCommands(input: {
  applicationId: string;
  applicationDependencies: readonly string[];
  buildlessParts: ReadonlySet<string>;
  presetCommands: ManagedComponentCommandSet;
  universalGates: Record<string, ReleaseGateCommand>;
  roleCommands: ManagedComponentCommandSet | null;
  partCommands: ManagedComponentCommandSet;
}): ManagedComponentCommandSet {
  if (input.roleCommands) {
    return {
      gates: {
        ...input.presetCommands.gates,
        ...input.universalGates,
        ...input.roleCommands.gates,
        ...input.partCommands.gates,
      },
      builds: {
        ...input.roleCommands.builds,
        ...input.partCommands.builds,
      },
    };
  }
  const applicationBuildId = partBuildId(input.applicationId);
  const applicationBuild = input.presetCommands.builds[applicationBuildId];
  if (!applicationBuild)
    throw new Error(`managed application preset has no ${applicationBuildId} build`);
  return {
    gates: {
      ...input.presetCommands.gates,
      ...input.universalGates,
      ...input.partCommands.gates,
    },
    builds: {
      ...input.presetCommands.builds,
      [applicationBuildId]: {
        ...applicationBuild,
        dependsOn: partBuildDependencies(
          input.applicationDependencies,
          input.buildlessParts,
        ),
      },
      ...input.partCommands.builds,
    },
  };
}

export function defineManagedApplicationRelease(
  input: DefineManagedApplicationReleaseInput,
): ManagedApplicationRelease {
  refuseNodeFactsInDeclaration(input, 'application');
  const releaseTransition =
    input.releaseTransition === undefined
      ? undefined
      : defineReleaseTransitionDeclaration(input.releaseTransition);
  const application = ManagedApplicationReleaseDeclarationSchema.parse(input.application);
  if (input.project.database && application.databaseInputs.length === 0) {
    throw new Error('Database-enabled managed application must declare databaseInputs');
  }
  const observation = resolveManagedApplicationObservation(input);
  const roles = applicationRoles(application, observation);
  const derived = derivedProbes(roles, input.readiness, readinessProbeId);
  const declaredProbes = input.project.probes ?? [];
  /* A probe bound to a process no role runs would verify no target: refused here, not dropped. */
  const roleProcesses = new Set(
    roles.filter((role) => role.schedule === undefined).map((role) => role.processName),
  );
  for (const probe of declaredProbes) {
    if (probe.process !== undefined && !roleProcesses.has(probe.process))
      throw new Error(
        `Probe ${probe.id} uses unknown process: ${probe.process} (the roles run ${[...roleProcesses].join(', ')})`,
      );
  }
  const probes = [...derived, ...declaredProbes];
  const probeIds = new Set(probes.map((probe) => probe.id));
  const declaration = managedRuntimeDeclaration(application, roles, probeIds);
  const preset = createManagedApplicationRuntimeComponentPreset(declaration, {
    commandCwd: application.packageRoot,
  });
  const parts = managedApplicationPartComponents({
    parts: application.parts ?? [],
    applicationPackageRoot: application.packageRoot,
    gateExecution: application.gateExecution,
    ...(application.resourceLimits ? { resourceLimits: application.resourceLimits } : {}),
  });
  const perRole = hasPerRoleComponents(application.roles);
  const roleComponents = perRole
    ? managedApplicationRoleComponents({
        roles: roles.map((role) => ({
          id: role.id,
          processName: role.processName,
          packageRoot: role.packageRoot,
          inputs: role.inputs ?? application.inputs,
          outputs: role.outputs ?? application.outputs,
          scripts: role.scripts,
          componentDependencies: role.componentDependencies,
          resourceLimits: role.resourceLimits,
        })),
        applicationPackageRoot: application.packageRoot,
        applicationBuildScript: application.scripts.build,
        applicationGates: managedApplicationGates(declaration),
        applicationDependencies: application.dependencies ?? [],
        buildlessParts: parts.buildless,
        gateExecution: application.gateExecution,
        ...(application.resourceLimits
          ? { resourceLimits: application.resourceLimits }
          : {}),
      })
    : null;
  const universalGates = buildManagedApplicationUniversalGates({
    gates: application.universalGates ?? [],
    applicationPackageRoot: application.packageRoot,
    applicationGateExecution: application.gateExecution,
    applicationGateLimits: application.resourceLimits?.gates,
  });
  const componentCommands = buildManagedComponentCommands({
    applicationId: application.id,
    applicationDependencies: application.dependencies ?? [],
    buildlessParts: parts.buildless,
    presetCommands: {
      gates: perRole
        ? applicationGatesWithMergedRoleLimits(preset.commands.gates, {
            roles,
            context: {
              applicationPackageRoot: application.packageRoot,
              applicationGates: managedApplicationGates(declaration),
            },
            applicationGateLimits: application.resourceLimits?.gates,
          })
        : preset.commands.gates,
      builds: preset.commands.builds,
    },
    universalGates: universalGates.commands,
    roleCommands: roleComponents?.commands ?? null,
    partCommands: parts.commands,
  });
  if (application.gateOverrides !== undefined)
    applyManagedGateOverrides(
      componentCommands.gates,
      application.gateOverrides,
      universalGates.gateIds,
    );
  const primaryBuildCommand = roleComponents
    ? presetCommand(
        roleComponents.commands.builds,
        roleComponents.components.flatMap((component) => component.builds),
        '-build',
      )
    : presetCommand(preset.commands.builds, preset.component.builds, '-build');
  const projectInput = withManagedApplicationProjectDefaults(input.project, {
    id: application.id,
    build: primaryBuildCommand,
    test: presetCommand(componentCommands.gates, preset.component.gates, '-test'),
  });
  const logRootOf = (role: ResolvedApplicationRole) =>
    roles.length === 1
      ? `runtime/${application.id}/logs`
      : `runtime/${application.id}/${role.id}/logs`;
  const processes = buildManagedProcesses(application, roles, logRootOf);
  const processLogDirectories = processes.flatMap((process) =>
    [process.logs.out, process.logs.error, process.logs.combined]
      .map((file) => path.posix.dirname(file))
      .filter((directory) => directory !== '.'),
  );
  const autoAvailabilityNotApplicable =
    isNonHttpOnlyApplication(application, roles) &&
    !probes.some((probe) => probe.phase === 'public') &&
    projectInput.availabilityMeasurement === undefined &&
    projectInput.availabilityMeasurementNotApplicable === undefined &&
    projectInput.processActivation?.targetBindingStrategy !== 'zero-downtime';
  const project = defineReleaseProject({
    ...projectInput,
    ...(autoAvailabilityNotApplicable
      ? {
          availabilityMeasurementNotApplicable:
            'Non-HTTP managed application roles expose no HTTP availability endpoint',
        }
      : {}),
    id: application.id,
    observation: {
      enabled: true,
      ...observation,
    },
    ...(application.release?.migrations
      ? { migrations: application.release.migrations }
      : {}),
    processSupervisor: processSupervisor(
      application,
      roles,
      input.systemdDriver,
      observation,
    ),
    managedApplicationRuntime: declaration,
    ...(roleComponents
      ? {
          managedApplicationComponents: {
            model: 'per-role' satisfies 'per-role',
            roles: roleComponents.components.map((component) => ({
              id: component.id,
              gates: component.gates,
            })),
          },
        }
      : {}),
    componentCommands,
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        ...roles.map((role) =>
          runtimeTarget(application, role, roleProbeIds(role, probeIds, declaredProbes)),
        ),
        ...managedApplicationStaticTargets(application.parts ?? []),
      ],
      routes: application.routes,
    },
    hostApps: { enabled: true },
    ...(application.runtime.webServerTraversal !== undefined
      ? { webServerTraversal: application.runtime.webServerTraversal }
      : {}),
    stateDirectories: [
      ...new Set([...projectInput.stateDirectories, ...processLogDirectories]),
    ].sort(),
    environmentNames: {
      required: projectInput.environmentNames?.required ?? [],
      ports: applicationRolePortNames(roles),
    },
    processes,
    probes,
  });
  const graphProbes = resolveManagedApplicationGraphProbes({
    probes,
    roles,
    parts: application.parts ?? [],
    declaredProbes,
    perRole,
    declaredUniversalProbes: application.universalProbes,
    roleProbeIds,
  });
  const componentGraph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    ignoredPaths: project.impact?.ignoredPaths ?? [],
    universalGates: roleComponents
      ? [...preset.component.gates, ...universalGates.gateIds].sort()
      : universalGates.gateIds,
    universalProbes: graphProbes.universalProbes,
    databaseInputs: application.databaseInputs,
    components: [
      ...(roleComponents
        ? roleComponents.components.map((component) => ({
            ...component,
            probes: graphProbes.roleComponentProbes[component.id] ?? [],
          }))
        : [
            {
              ...preset.component,
              dependencies: application.dependencies ?? [],
              probes: graphProbes.singleComponentProbes,
            },
          ]),
      ...parts.components.map((component) => ({
        ...component,
        probes: graphProbes.partComponentProbes[component.id] ?? [],
      })),
    ],
  });
  return {
    declaration: application,
    project,
    componentGraph,
    ...(releaseTransition ? { releaseTransition } : {}),
  };
}
