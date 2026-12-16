import { explainSwitchTraffic } from '../adapters/systemd-switch-explain.ts';
import { hasRoutedSystemdRoles } from '../adapters/systemd-switch-roles.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import type { TrafficSwitchingExplanation } from '../contract/traffic-switching.ts';
import type { ComponentGraph } from '../plan/component-plan.ts';
import type { ExecutionCapability } from '../system/execution-capability.ts';
import {
  type ExplainedNodeFacts,
  NODE_ANSWERED_FIELDS,
  RELEASE_EXPLAIN_SCHEMA,
  type ReleaseExplain,
  type ReleaseExplainComponent,
  type ReleaseExplainRole,
  type ReleaseExplainRoute,
  ReleaseExplainSchema,
} from './project-explain-schema.ts';

function normalizeForJson(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, entry: unknown) =>
      typeof entry === 'function' ? `[function ${entry.name || 'anonymous'}]` : entry,
    ),
  );
}

function systemdProcessBindings(project: RepositoryReleaseProject) {
  const bindings = project.processSupervisor.runtimeBindings;
  return bindings?.kind === 'systemd' ? bindings.processes : {};
}

function deriveExplainRoles(project: RepositoryReleaseProject): ReleaseExplainRole[] {
  const bindings = systemdProcessBindings(project);
  const processByName = new Map(project.processes.map((proc) => [proc.name, proc]));
  const targets = project.runtimeManifest?.targets;

  if (targets !== undefined && targets.length > 0) {
    return targets.map((target): ReleaseExplainRole => {
      if (target.kind === 'static') {
        return {
          id: target.id,
          kind: 'static',
          process: null,
          unit: null,
          executable: null,
          cwd: null,
          launcher: null,
          launcherArgs: [],
          args: [],
          portEnv: [],
          singleInstance: null,
          exclusiveResource: null,
          dependsOn: [],
          probes: [...target.probes],
          stopTimeoutMs: null,
          outputs: [],
        };
      }
      if (target.kind === 'docker') {
        return {
          id: target.id,
          kind: 'docker',
          process: null,
          unit: target.containerName,
          executable: null,
          cwd: null,
          launcher: null,
          launcherArgs: [],
          args: [],
          portEnv: [],
          singleInstance: null,
          exclusiveResource: null,
          dependsOn: [],
          probes: [...target.probes],
          stopTimeoutMs: null,
          outputs: [],
        };
      }
      const processName = target.operator?.process ?? null;
      const proc =
        (processName !== null ? processByName.get(processName) : undefined) ??
        processByName.get(target.id);
      const binding = proc ? bindings[proc.name] : undefined;
      return {
        id: target.id,
        kind: 'systemd',
        process: proc?.name ?? processName,
        unit: target.unit ?? binding?.unit ?? null,
        executable: proc?.executable ?? null,
        cwd: proc?.cwd ?? null,
        launcher: binding?.boot?.launcher ?? proc?.interpreter ?? null,
        launcherArgs: [...(binding?.boot?.launcherArgs ?? [])],
        args: [...(proc?.args ?? binding?.boot?.args ?? [])],
        portEnv: [...(proc?.portEnv ?? [])],
        singleInstance: proc?.singleInstance ?? null,
        exclusiveResource: proc?.exclusiveResource ?? null,
        dependsOn: [...(proc?.dependsOn ?? [])],
        probes: [...target.probes],
        stopTimeoutMs: proc?.stopTimeoutMs ?? binding?.boot?.stopTimeoutMs ?? null,
        outputs: [...(proc?.outputs ?? [])],
      };
    });
  }

  const kind = project.processSupervisor.id === 'systemd' ? 'systemd' : 'process';
  return project.processes.map((proc): ReleaseExplainRole => {
    const binding = bindings[proc.name];
    return {
      id: proc.name,
      kind,
      process: proc.name,
      unit: binding?.unit ?? null,
      executable: proc.executable,
      cwd: proc.cwd,
      launcher: binding?.boot?.launcher ?? proc.interpreter ?? null,
      launcherArgs: [...(binding?.boot?.launcherArgs ?? [])],
      args: [...(proc.args ?? binding?.boot?.args ?? [])],
      portEnv: [...proc.portEnv],
      singleInstance: proc.singleInstance ?? null,
      exclusiveResource: proc.exclusiveResource ?? null,
      dependsOn: [...(proc.dependsOn ?? [])],
      probes: project.probes
        .filter((probe) => probe.process === proc.name)
        .map((probe) => probe.id),
      stopTimeoutMs: proc.stopTimeoutMs ?? binding?.boot?.stopTimeoutMs ?? null,
      outputs: [...proc.outputs],
    };
  });
}

function deriveExplainComponents(
  project: RepositoryReleaseProject,
  roles: readonly ReleaseExplainRole[],
  componentGraph?: ComponentGraph,
): {
  components: ReleaseExplainComponent[];
  universalGates: string[];
  universalProbes: string[];
} {
  if (componentGraph !== undefined) {
    return {
      components: componentGraph.components.map((component) => ({
        id: component.id,
        inputs: [...component.inputs],
        outputs: [...component.outputs],
        dependencies: [...component.dependencies],
        gates: [...component.gates],
        builds: [...component.builds],
        probes: [...component.probes],
      })),
      universalGates: [...componentGraph.universalGates],
      universalProbes: [...componentGraph.universalProbes],
    };
  }

  const allGates = Object.keys(project.componentCommands?.gates ?? {}).sort();
  const allBuilds = Object.keys(project.componentCommands?.builds ?? {}).sort();
  const allProbes = project.probes.map((probe) => probe.id);

  if (project.managedApplicationComponents !== undefined) {
    const ownedGates = new Set<string>();
    const roleById = new Map(roles.map((role) => [role.id, role]));
    const components: ReleaseExplainComponent[] =
      project.managedApplicationComponents.roles.map((entry) => {
        for (const gate of entry.gates) ownedGates.add(gate);
        const role = roleById.get(entry.id);
        const buildId = `${entry.id}-build`;
        return {
          id: entry.id,
          inputs: [...(project.managedApplicationRuntime?.inputs ?? [])],
          outputs: [...(role?.outputs ?? [])],
          dependencies: [],
          gates: [...entry.gates],
          builds: allBuilds.includes(buildId) ? [buildId] : [],
          probes: [...(role?.probes ?? [])],
        };
      });
    return {
      components,
      universalGates: allGates.filter((gate) => !ownedGates.has(gate)),
      universalProbes: allProbes,
    };
  }

  if (project.managedApplicationRuntime !== undefined) {
    return {
      components: [
        {
          id: project.managedApplicationRuntime.componentId,
          inputs: [...project.managedApplicationRuntime.inputs],
          outputs: [...project.managedApplicationRuntime.artifactPaths],
          dependencies: [],
          gates: allGates,
          builds: allBuilds,
          probes: allProbes,
        },
      ],
      universalGates: [],
      universalProbes: allProbes,
    };
  }

  return {
    components: [],
    universalGates: allGates,
    universalProbes: allProbes,
  };
}

function deriveExplainRoutes(project: RepositoryReleaseProject): ReleaseExplainRoute[] {
  return (project.runtimeManifest?.routes ?? []).map((route) => ({
    id: route.id,
    targetId: route.targetId,
    pathPrefix: route.pathPrefix,
    exposure: route.exposure,
    tls: route.tls,
    ...(route.logging !== undefined ? { logging: route.logging } : {}),
  }));
}

function deriveExplainMigrations(project: RepositoryReleaseProject):
  | {
      readonly engine: string;
      readonly root: string;
      readonly lockFile?: string;
      readonly squashedMigrations?: string[];
    }
  | undefined {
  const policy = project.database?.adapter.safetyPolicy();
  const squashed = policy?.squashedMigrations;
  if (squashed !== undefined && new Set(squashed).size !== squashed.length) {
    const seen = new Set<string>();
    const duplicates = [
      ...new Set(
        squashed.filter((name) => {
          if (seen.has(name)) return true;
          seen.add(name);
          return false;
        }),
      ),
    ].sort();
    throw new Error(
      `squashed-migrations-invalid: declared squashedMigrations contain duplicate entries: ${duplicates.join(', ')}`,
    );
  }
  const squashedMigrations =
    squashed !== undefined && squashed.length > 0 ? [...squashed].sort() : undefined;
  if (project.migrations !== undefined) {
    return squashedMigrations !== undefined
      ? { ...project.migrations, squashedMigrations }
      : project.migrations;
  }
  if (
    squashedMigrations !== undefined &&
    project.database !== undefined &&
    policy !== undefined
  ) {
    return {
      engine: project.database.adapter.id,
      root: policy.migrationsRoot,
      squashedMigrations,
    };
  }
  return undefined;
}

export interface BuildReleaseExplainInput {
  project: RepositoryReleaseProject;
  capability?: ExecutionCapability | undefined;
  nodeFacts?: ExplainedNodeFacts | undefined;
  trafficSwitching?: TrafficSwitchingExplanation | undefined;
  componentGraph?: ComponentGraph | undefined;
}

/**
 * Build and validate the versioned `release-explain/v1` document for a release project.
 *
 * Keeps all resolved project fields alongside canonical typed sections (`roles`, `components`,
 * `universalGates`, `universalProbes`, `commands`, `componentCommands`, `processes`, `probes`,
 * `routes`, `trafficSwitching`, `nodeFacts`, `executionCapability`) so callers can diff plans
 * and write semantic tests without snapshotting raw internals.
 */
function defaultTrafficSwitching(
  project: RepositoryReleaseProject,
): TrafficSwitchingExplanation | undefined {
  if (
    project.processSupervisor.explainTrafficSwitching === undefined ||
    project.processSupervisor.runtimeBindings?.kind !== 'systemd' ||
    !hasRoutedSystemdRoles(project)
  ) {
    return undefined;
  }
  return explainSwitchTraffic({
    project,
    runtime: { processes: project.processSupervisor.runtimeBindings.processes },
  });
}

export function buildReleaseExplain(input: BuildReleaseExplainInput): ReleaseExplain {
  const { project, capability, nodeFacts, componentGraph } = input;
  const trafficSwitching = input.trafficSwitching ?? defaultTrafficSwitching(project);
  const identity = resolveReleaseObservationIdentity(project);
  const roles = deriveExplainRoles(project);
  const { components, universalGates, universalProbes } = deriveExplainComponents(
    project,
    roles,
    componentGraph,
  );
  const routes = deriveExplainRoutes(project);
  const migrations = deriveExplainMigrations(project);

  const raw = {
    schema: RELEASE_EXPLAIN_SCHEMA,
    ...project,
    ...(migrations !== undefined ? { migrations } : {}),
    environment: identity?.environment ?? null,
    deploymentId: identity?.deploymentId ?? null,
    roles,
    components,
    universalGates,
    universalProbes,
    routes,
    ...(capability ? { executionCapability: capability } : {}),
    nodeFacts: nodeFacts ?? {
      resolvedOn: 'node',
      fields: [...NODE_ANSWERED_FIELDS],
      ask: 'explain --node',
    },
    ...(trafficSwitching ? { trafficSwitching } : {}),
  };

  return ReleaseExplainSchema.parse(normalizeForJson(raw));
}

/**
 * The project as the engine will run it, serialized as a validated `release-explain/v1` JSON document.
 *
 * A declaration that leaves fields to defaults is shorter to write and harder to read: what the
 * release will actually do is no longer on the page. This puts it back on one — every field, with
 * the defaults filled in and validated under `ReleaseExplainSchema`. Adapters and probes are code,
 * so they print as `[function <name>]` rather than disappearing.
 */
export function explainReleaseProject(
  project: RepositoryReleaseProject,
  capability?: ExecutionCapability,
  nodeFacts?: ExplainedNodeFacts,
  trafficSwitching?: TrafficSwitchingExplanation,
  componentGraph?: ComponentGraph,
): string {
  return JSON.stringify(
    buildReleaseExplain({
      project,
      capability,
      nodeFacts,
      trafficSwitching,
      componentGraph,
    }),
    null,
    2,
  );
}
