import path from 'node:path';
import type { z } from 'zod';
import { canonicalDigest } from '../../../src/index.ts';
import {
  assertPackageScripts,
  checkManagedApplicationRuntime,
  type ManagedApplicationRuntimeCheck,
} from '../adapters/managed-application-runtime-check.ts';
import type { SystemdSupervisorDriver } from '../adapters/systemd-host-driver.ts';
import type { SystemdTargetBindingHandoff } from '../adapters/systemd-runtime.ts';
import type { ReleaseProcessSupervisor } from '../contract/adapters.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from '../contract/commands.ts';
import {
  defineReleaseTransitionDeclaration,
  type ReleaseTransitionDeclaration,
} from '../contract/deploy-config.ts';
import { defineReleaseProject, type ReleaseProject } from '../contract/project.ts';
import { withWireKitProject } from '../contract/wire-kit.ts';
import { type ComponentGraph, ComponentGraphSchema } from '../plan/component-plan.ts';
import { managedApplicationSystemdStopTimeoutMs } from '../supervisor/systemd-boot-binding.ts';
import {
  deploymentProcessPrefix,
  type ResolvedApplicationRole,
} from './application-role.ts';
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
  partBuildId,
} from './managed-application-parts.ts';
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
  roleComponentGateIds,
} from './managed-application-role-components.ts';
import { createManagedApplicationRuntimeComponentPreset } from './managed-application-runtime-preset.ts';
import { resolveManagedApplicationGraphProbes } from './managed-application-selective-probes.ts';
import { buildManagedApplicationUniversalGates } from './managed-application-universal-gates.ts';

export interface DefineManagedApplicationReleaseInput {
  application: z.input<typeof ManagedApplicationReleaseDeclarationSchema>;
  /** Anything `managed-application-project-defaults.ts` answers may be left out. */
  project: ManagedApplicationProjectShorthand;
  /** Absent means the primary production deployment. */
  observation?: { deploymentId: string; environment: string };
  /** Absent means "derive it from what the role declared", never "there is none". */
  readiness?: ManagedApplicationReadinessProbe;
  pm2Supervisor?: ReleaseProcessSupervisor;
  systemdDriver?: SystemdSupervisorDriver;
  systemdTargetBindingHandoff?: SystemdTargetBindingHandoff;
  releaseTransition?: ReleaseTransitionDeclaration;
}

export interface ManagedApplicationRelease {
  declaration: ManagedApplicationReleaseDeclaration;
  project: ReleaseProject;
  componentGraph: ComponentGraph;
  releaseTransition?: ReleaseTransitionDeclaration;
}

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

function buildManagedProcesses(
  application: ManagedApplicationReleaseDeclaration,
  roles: readonly ResolvedApplicationRole[],
  logRootOf: (role: ResolvedApplicationRole) => string,
  observation: { deploymentId: string; environment: string },
) {
  const wireProjectId = deploymentProcessPrefix(application.id, observation);
  return roles.map((role) => {
    const effectiveStopExitPolicy = role.stopExitPolicy ?? role.exclusive?.stopExit;
    const isPm2 = application.runtime.mode === 'pm2';
    const mergedStatePathsEnv = {
      ...(application.statePathsEnv ?? {}),
      ...(role.statePathsEnv ?? {}),
    };
    const pm2WireServices =
      isPm2 && application.runtime.wireServices?.length
        ? withWireKitProject(
            application.runtime.wireServices
              .filter((service) => service.role === undefined || service.role === role.id)
              .map(({ role: _role, ...service }) => service),
            wireProjectId,
          )
        : [];
    const pm2StopTimeoutMs =
      isPm2 && (role.stopTimeoutMs !== undefined || effectiveStopExitPolicy !== undefined)
        ? (role.stopTimeoutMs ??
          managedApplicationSystemdStopTimeoutMs(application.shutdown))
        : undefined;
    const customLogs = application.roles.length === 0 ? application.logs : role.logs;
    return {
      name: role.processName,
      cwd: role.cwd ?? role.packageRoot ?? application.packageRoot,
      executable: role.entrypoint,
      outputs: role.outputs ?? application.outputs,
      runtimeStatePaths:
        application.roles.length === 0
          ? [...(application.runtimeStatePaths ?? [])]
          : [...(role.runtimeStatePaths ?? [])],
      ...(role.dependsOnProcessNames?.length
        ? { dependsOn: [...role.dependsOnProcessNames] }
        : {}),
      stateRootEnv: application.stateRootEnvironment,
      ...(Object.keys(mergedStatePathsEnv).length > 0
        ? { statePathsEnv: mergedStatePathsEnv }
        : {}),
      portEnv: role.portEnvironmentName ? [role.portEnvironmentName] : [],
      ...(isPm2 && role.args?.length ? { args: [...role.args] } : {}),
      ...(isPm2 && role.interpreter ? { interpreter: role.interpreter } : {}),
      ...(isPm2 && role.interpreterArgs?.length
        ? { interpreterArgs: [...role.interpreterArgs] }
        : {}),
      ...(role.environment && Object.keys(role.environment).length > 0
        ? { environment: { ...role.environment } }
        : {}),
      ...(role.exclusive ? { exclusiveResource: role.exclusive.resource } : {}),
      ...(pm2WireServices && pm2WireServices.length > 0
        ? { wireServices: pm2WireServices }
        : {}),
      ...(isPm2 && effectiveStopExitPolicy
        ? { stopExitPolicy: effectiveStopExitPolicy }
        : {}),
      ...(pm2StopTimeoutMs !== undefined ? { stopTimeoutMs: pm2StopTimeoutMs } : {}),
      ...(isPm2 && role.restart ? { restart: { ...role.restart } } : {}),
      logs: customLogs
        ? { ...customLogs }
        : {
            out: `${logRootOf(role)}/out.log`,
            error: `${logRootOf(role)}/error.log`,
            combined: `${logRootOf(role)}/combined.log`,
          },
    };
  });
}

interface ManagedComponentCommandSet {
  gates: Record<string, ReleaseGateCommand>;
  builds: Record<string, ReleaseBuildCommand>;
}

/**
 * Assemble project component commands from the exact components present in `componentGraph`.
 * Per-role components replace the single application-wide preset, so preset commands are omitted
 * whenever `roleCommands` is non-null.
 */
function buildManagedComponentCommands(input: {
  applicationId: string;
  applicationDependencies: readonly string[];
  presetCommands: ManagedComponentCommandSet;
  universalGates: Record<string, ReleaseGateCommand>;
  roleCommands: ManagedComponentCommandSet | null;
  partCommands: ManagedComponentCommandSet;
}): ManagedComponentCommandSet {
  if (input.roleCommands) {
    return {
      gates: {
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
        dependsOn: input.applicationDependencies.map(partBuildId),
      },
      ...input.partCommands.builds,
    },
  };
}

export function defineManagedApplicationRelease(
  input: DefineManagedApplicationReleaseInput,
): ManagedApplicationRelease {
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
  const probes = [...derived, ...declaredProbes];
  const probeIds = new Set(probes.map((probe) => probe.id));
  const declaration = managedRuntimeDeclaration(application, roles, probeIds);
  const preset = createManagedApplicationRuntimeComponentPreset(declaration, {
    commandCwd: application.packageRoot,
  });
  const parts = managedApplicationPartComponents({
    parts: application.parts ?? [],
    applicationPackageRoot: application.packageRoot,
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
        applicationDependencies: application.dependencies ?? [],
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
    presetCommands: preset.commands,
    universalGates: universalGates.commands,
    roleCommands: roleComponents?.commands ?? null,
    partCommands: parts.commands,
  });
  const projectInput = withManagedApplicationProjectDefaults(input.project, {
    id: application.id,
    runtimeRoot: application.runtime.runtimeRoot,
    build: presetCommand(preset.commands.builds, preset.component.builds, '-build'),
    test: presetCommand(preset.commands.gates, preset.component.gates, '-test'),
  });
  const logRootOf = (role: ResolvedApplicationRole) =>
    roles.length === 1
      ? `runtime/${application.id}/logs`
      : `runtime/${application.id}/${role.id}/logs`;
  const processes = buildManagedProcesses(application, roles, logRootOf, observation);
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
    ...(application.runtime.runtimeRoot
      ? { runtimeRoot: application.runtime.runtimeRoot }
      : {}),
    ...(application.release?.migrations
      ? { migrations: application.release.migrations }
      : {}),
    environmentFile: application.runtime.environmentFile,
    processSupervisor: processSupervisor(
      application,
      roles,
      input.pm2Supervisor,
      input.systemdDriver,
      observation,
      input.systemdTargetBindingHandoff,
    ),
    managedApplicationRuntime: declaration,
    ...(roleComponents
      ? {
          managedApplicationComponents: {
            model: 'per-role' satisfies 'per-role',
            roles: roles.map((role) => ({
              id: role.id,
              gates: roleComponentGateIds(role),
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
    universalGates: universalGates.gateIds,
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

/** Adoption is a check: the scripts and the lock the declaration names are there. Nothing is written. */
export async function adoptManagedApplicationRelease(input: {
  release: ManagedApplicationRelease;
  projectRoot: string;
}): Promise<ManagedApplicationRuntimeCheck> {
  const declaration = input.release.project.managedApplicationRuntime;
  if (!declaration) throw new Error('Managed application declaration is missing');
  const rootPackageRoot = input.release.declaration.packageRoot;
  const checked = await checkManagedApplicationRuntime({
    projectRoot: input.projectRoot,
    declaration:
      declaration.packageRoot === rootPackageRoot
        ? declaration
        : { ...declaration, packageRoot: rootPackageRoot },
  });
  const check =
    declaration.packageRoot === rootPackageRoot
      ? checked
      : { ...checked, declarationSha256: canonicalDigest(declaration) };
  for (const part of input.release.declaration.parts ?? [])
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        part.packageRoot ?? rootPackageRoot,
        'package.json',
      ),
      scripts: [part.scripts.build, part.scripts.check, part.scripts.test].filter(
        (script): script is string => script !== undefined,
      ),
    });
  for (const role of input.release.declaration.roles) {
    if (!role.scripts) continue;
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        role.packageRoot ?? rootPackageRoot,
        'package.json',
      ),
      scripts: [role.scripts.build, role.scripts.check, role.scripts.test].filter(
        (script): script is string => script !== undefined,
      ),
    });
  }
  for (const gate of input.release.declaration.universalGates ?? []) {
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        gate.packageRoot ?? rootPackageRoot,
        'package.json',
      ),
      scripts: [gate.script],
    });
  }
  return check;
}
