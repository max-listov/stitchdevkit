import path from 'node:path';
import type { z } from 'zod';
import {
  assertPackageScripts,
  checkManagedApplicationRuntime,
  type ManagedApplicationRuntimeCheck,
} from '../adapters/managed-application-runtime-check.ts';
import type { SystemdSupervisorDriver } from '../adapters/systemd-host-driver.ts';
import type { ReleaseProcessSupervisor } from '../contract/adapters.ts';
import {
  defineReleaseTransitionDeclaration,
  type ReleaseTransitionDeclaration,
} from '../contract/deploy-config.ts';
import { defineReleaseProject, type ReleaseProject } from '../contract/project.ts';
import { type ComponentGraph, ComponentGraphSchema } from '../plan/component-plan.ts';
import { managedApplicationSystemdStopTimeoutMs } from '../supervisor/systemd-boot-binding.ts';
import {
  applicationRolePortNames,
  type ResolvedApplicationRole,
} from './application-role.ts';
import {
  applicationRoles,
  derivedProbes,
  managedRuntimeDeclaration,
  presetCommand,
  processSupervisor,
  readinessProbeId,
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
import { createManagedApplicationRuntimeComponentPreset } from './managed-application-runtime-preset.ts';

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
  const probes = derivedProbes(roles, input.readiness, readinessProbeId);
  const probeIds = new Set(probes.map((probe) => probe.id));
  const declaration = managedRuntimeDeclaration(application, roles);
  const preset = createManagedApplicationRuntimeComponentPreset(declaration);
  const parts = managedApplicationPartComponents({
    parts: application.parts ?? [],
    applicationPackageRoot: application.packageRoot,
    ...(application.resourceLimits ? { resourceLimits: application.resourceLimits } : {}),
  });
  /*
   * The application's own build waits for the builds of the parts it depends on, and its
   * component is selected when one of them changes; the parts' commands sit beside its own.
   */
  const applicationBuildId = partBuildId(application.id);
  const applicationBuild = preset.commands.builds[applicationBuildId];
  if (!applicationBuild)
    throw new Error(`managed application preset has no ${applicationBuildId} build`);
  const componentCommands = {
    gates: { ...preset.commands.gates, ...parts.commands.gates },
    builds: {
      ...preset.commands.builds,
      [applicationBuildId]: {
        ...applicationBuild,
        dependsOn: (application.dependencies ?? []).map(partBuildId),
      },
      ...parts.commands.builds,
    },
  };
  const projectInput = withManagedApplicationProjectDefaults(input.project, {
    id: application.id,
    runtimeRoot: application.runtime.runtimeRoot,
    build: presetCommand(preset.commands.builds, preset.component.builds, '-build'),
    test: presetCommand(preset.commands.gates, preset.component.gates, '-test'),
  });
  /*
   * One role keeps the application's log root exactly where it was; several put
   * each role under its own, because two roles writing one combined log is a
   * log nobody can attribute.
   */
  const logRootOf = (role: ResolvedApplicationRole) =>
    roles.length === 1
      ? `runtime/${application.id}/logs`
      : `runtime/${application.id}/${role.id}/logs`;
  /* One expression for the file the unit writes and the manifest declares. */
  const combinedLogOf = (role: ResolvedApplicationRole) =>
    `${logRootOf(role)}/combined.log`;
  const project = defineReleaseProject({
    ...projectInput,
    id: application.id,
    observation: {
      enabled: true,
      ...observation,
    },
    /*
     * A declared root is imported as ownership; an undeclared one is issued by
     * the node on the release path. The reference application therefore no
     * longer has to know where it will live in order to be released, which is
     * the whole claim "the node owns the runtime root" was making.
     */
    ...(application.runtime.runtimeRoot
      ? { runtimeRoot: application.runtime.runtimeRoot }
      : {}),
    /* Declared as bytes; the node reads the root rather than running a command. */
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
    ),
    managedApplicationRuntime: declaration,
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
          runtimeTarget(
            application,
            role,
            probeIds.has(readinessProbeId(role)) ? [readinessProbeId(role)] : [],
          ),
        ),
        ...managedApplicationStaticTargets(application.parts ?? []),
      ],
      /*
       * The roles as declared. A route's upstream used to be derived here from the
       * role's port variable, because the declaration carried a URL somebody had
       * typed; it carries neither a URL nor a domain now — the passport places the
       * role, and materialization fills the route from that placement and the
       * reservation the node made for it.
       */
      routes: application.routes,
    },
    /*
     * The catalog is the node's inventory of what it owns, and a deployment under PM2 is owned. The
     * activation registers it with the repository its passport names, so the node attributes its
     * process without anyone declaring it a second time.
     */
    hostApps: { enabled: true },
    stateDirectories: [
      ...new Set([...projectInput.stateDirectories, ...roles.map(logRootOf)]),
    ].sort(),
    /*
     * The port names are derived from the roles rather than declared beside
     * them. Two declarations of one fact are free to disagree, and this one
     * decides which port the node reserves for which listener.
     */
    environmentNames: {
      required: projectInput.environmentNames?.required ?? [],
      ports: applicationRolePortNames(roles),
    },
    processes: roles.map((role) => ({
      name: role.processName,
      cwd: application.packageRoot,
      executable: role.entrypoint,
      outputs: application.outputs,
      runtimeStatePaths: [],
      stateRootEnv: application.stateRootEnvironment,
      /*
       * The name this role reads its port from, derived from the role rather
       * than declared a second time beside it. Without it the node reserved the
       * port and handed the process nothing.
       */
      portEnv: role.portEnvironmentName ? [role.portEnvironmentName] : [],
      /*
       * A role that holds an exclusive resource is replaced only after its predecessor is proven
       * gone: under PM2 by the stop contract it declares, with the drain window the application's
       * shutdown budget allows, under systemd by the unit's own stop.
       */
      ...(role.exclusive
        ? {
            exclusiveResource: role.exclusive.resource,
            ...(application.runtime.mode === 'pm2' && role.exclusive.stopExit
              ? {
                  stopExitPolicy: role.exclusive.stopExit,
                  stopTimeoutMs: managedApplicationSystemdStopTimeoutMs(
                    application.shutdown,
                  ),
                }
              : {}),
          }
        : {}),
      logs: {
        out: `${logRootOf(role)}/out.log`,
        error: `${logRootOf(role)}/error.log`,
        combined: combinedLogOf(role),
      },
    })),
    probes,
  });
  const componentGraph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    ignoredPaths: project.impact?.ignoredPaths ?? [],
    universalGates: [],
    universalProbes: [...probeIds].sort(),
    databaseInputs: application.databaseInputs,
    components: [
      { ...preset.component, dependencies: application.dependencies ?? [], probes: [] },
      ...parts.components,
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
  const check = await checkManagedApplicationRuntime({
    projectRoot: input.projectRoot,
    declaration,
  });
  /* Each part's scripts are the application's too: a part whose build is missing fails the same way. */
  for (const part of input.release.declaration.parts ?? [])
    await assertPackageScripts({
      packageFile: path.join(
        path.resolve(input.projectRoot),
        part.packageRoot ?? input.release.declaration.packageRoot,
        'package.json',
      ),
      scripts: [part.scripts.build, part.scripts.check, part.scripts.test].filter(
        (script): script is string => script !== undefined,
      ),
    });
  return check;
}
