import path from 'node:path';
import type { z } from 'zod';
import { ReleasePublicSummarySourceSchema } from '../../../src/release-public-summary-source.ts';
import type { AppTreeSnapshot } from '../app/app-tree-snapshot.ts';
import { isValidEnvironmentName } from '../app/release-env-flag.ts';
import { type ComponentGraph, ComponentGraphSchema } from '../plan/component-plan.ts';
import {
  type OperatorDeployMode,
  OperatorDeployModeSchema,
} from '../transports/operator-deploy-mode.ts';
import {
  assertEveryCommandIsReached,
  assertNoGateRunsTwice,
  withManagedApplicationGates,
} from './component-command-coverage.ts';
import { resolveReleaseObservationIdentity } from './observation.ts';
import type {
  ReachableReleaseProject,
  ReleaseProject,
  RepositoryReleaseProject,
} from './project.ts';

/**
 * Which transport a bare `bun run deploy` takes. The declaration belongs to
 * the project: a team that wants every release visible as one GitHub Actions
 * run declares `{ default: 'actions' }` once instead of remembering a flag on
 * every deploy. Any other transport stays one explicit flag away.
 */
interface ReleaseTransportDeclaration {
  default: OperatorDeployMode;
}

/**
 * Where a release's transition is delivered for the running application:
 * a directory under the deployment's state root, one JSON file per release
 * invocation. Declared, not assumed — a project that reads nothing gets nothing.
 */
export interface ReleaseTransitionDeclaration {
  stateDirectory: string;
  publicSummary?: z.infer<typeof ReleasePublicSummarySourceSchema>;
}

/** One validation boundary for direct configurations and managed declarations. */
export function defineReleaseTransitionDeclaration(
  declaration: ReleaseTransitionDeclaration,
): ReleaseTransitionDeclaration {
  const directory = declaration?.stateDirectory;
  if (typeof directory !== 'string')
    throw new Error('releaseTransition.stateDirectory is required for declared delivery');
  if (
    path.isAbsolute(directory) ||
    directory.split(/[\\/]/).some((part) => part === '..' || part === '')
  )
    throw new Error(
      `releaseTransition.stateDirectory must be a relative path inside the state root: ${directory}`,
    );
  return {
    stateDirectory: directory,
    ...(declaration.publicSummary === undefined
      ? {}
      : {
          publicSummary: ReleasePublicSummarySourceSchema.parse(
            declaration.publicSummary,
          ),
        }),
  };
}

/**
 * What a site's release compares before its files travel: the addresses the live site answers
 * at must answer in the candidate, unless the declaration retires them.
 */
interface ReleaseSiteAddressDeclaration {
  retiredAddresses: readonly string[];
}

/**
 * A runner DevKit generates from the project's declaration, for a project that keeps no runner
 * file: `runnerEntrypoint` is then the path the generated runner takes beside the declaration,
 * which is not on disk, and `program` is what runs it again (the `devkit release` command).
 */
export interface GeneratedReleaseRunner {
  /** Absolute path of the declaration module the runner imports. */
  declaration: string;
  /** Absolute path of the program that runs the generated runner with other arguments. */
  program: string;
  /** Target deployment environment pinned inside the generated runner source. */
  environment?: string;
  /** What expanding a short declaration read of the repository; the runner carries it to the node. */
  appTree?: AppTreeSnapshot;
}

/**
 * A deploy configuration. The release machine runs one whose project is bound to its node and
 * reachable by the binding's alias (the default); a declaration states one whose project is the
 * repository half, and `devkit release` binds it before any command that needs the node.
 */
export interface ReleaseDeployConfig<
  Project extends RepositoryReleaseProject = ReachableReleaseProject,
> {
  project: Project;
  projectRoot: string;
  artifactRoot: string;
  runnerEntrypoint: string;
  generatedRunner?: GeneratedReleaseRunner;
  componentGraph?: ComponentGraph;
  transport?: ReleaseTransportDeclaration;
  releaseTransition?: ReleaseTransitionDeclaration;
  siteAddresses?: ReleaseSiteAddressDeclaration;
  /**
   * Where this machine keeps what the project's releases carry between runs on it: the source
   * gates' tool caches and the records of their green runs, which a release of the same tree
   * counts. This user's local-check state of the project by default, which is also where
   * `release:check` records.
   */
  operatorStateRoot?: string;
}

interface ReleaseDeployConfigInput<
  Project extends RepositoryReleaseProject = ReachableReleaseProject,
> {
  project: Project;
  projectRoot: string;
  artifactRoot: string;
  runnerEntrypoint: string;
  generatedRunner?: GeneratedReleaseRunner;
  componentGraph?: z.input<typeof ComponentGraphSchema>;
  transport?: ReleaseTransportDeclaration;
  releaseTransition?: ReleaseTransitionDeclaration;
  siteAddresses?: ReleaseSiteAddressDeclaration;
  operatorStateRoot?: string;
}

/** Transport-only operations accept a config without a graph; a planned deploy does not. */
export function assertSingleCommandDeployConfig<Project extends RepositoryReleaseProject>(
  config: ReleaseDeployConfig<Project>,
): void {
  if (!config.componentGraph) {
    throw new Error(
      'Single-command deploy requires componentGraph in ReleaseDeployConfig; no release version or tag was created',
    );
  }
  defineReleaseDeployConfig(config);
}

/**
 * Fill omitted `component.outputs` from owned `project.processes[].outputs` without mutating the
 * caller's input. Explicit `outputs` (including `[]`) are kept untouched so mismatches and empty
 * overrides still fail closed, and multi-process disagreements are still caught by validation below.
 */
function inferComponentOutputs(
  rawGraph: z.input<typeof ComponentGraphSchema>,
  projectProcesses: ReleaseProject['processes'],
): z.input<typeof ComponentGraphSchema> {
  if (
    typeof rawGraph !== 'object' ||
    rawGraph === null ||
    !Array.isArray(rawGraph.components)
  ) {
    return rawGraph;
  }
  const byName = new Map(projectProcesses.map((entry) => [entry.name, entry]));
  return {
    ...rawGraph,
    components: rawGraph.components.map((component) => {
      if (
        typeof component !== 'object' ||
        component === null ||
        component.outputs !== undefined ||
        !Array.isArray(component.processes) ||
        component.processes.length === 0
      ) {
        return component;
      }
      const firstProcessName = component.processes[0];
      const matched =
        typeof firstProcessName === 'string' ? byName.get(firstProcessName) : undefined;
      if (matched === undefined) return component;
      return {
        ...component,
        outputs: [...matched.outputs],
      };
    }),
  };
}

export function defineReleaseDeployConfig<
  Project extends RepositoryReleaseProject = ReachableReleaseProject,
>(config: ReleaseDeployConfigInput<Project>): ReleaseDeployConfig<Project> {
  const absolutePaths: Record<string, string> = {
    projectRoot: config.projectRoot,
    artifactRoot: config.artifactRoot,
    runnerEntrypoint: config.runnerEntrypoint,
    ...(config.operatorStateRoot === undefined
      ? {}
      : { operatorStateRoot: config.operatorStateRoot }),
    ...(config.generatedRunner
      ? {
          'generatedRunner.declaration': config.generatedRunner.declaration,
          'generatedRunner.program': config.generatedRunner.program,
        }
      : {}),
  };
  for (const [name, value] of Object.entries(absolutePaths)) {
    if (!path.isAbsolute(value)) {
      throw new Error(`Release deploy ${name} must be absolute: ${value}`);
    }
  }
  const relativeEntrypoint = path.relative(config.projectRoot, config.runnerEntrypoint);
  if (relativeEntrypoint === '..' || relativeEntrypoint.startsWith(`..${path.sep}`)) {
    throw new Error('Release runner entrypoint must belong to the consumer project');
  }
  if (
    config.generatedRunner &&
    path.dirname(config.generatedRunner.declaration) !==
      path.dirname(config.runnerEntrypoint)
  )
    throw new Error(
      'A generated release runner sits beside its declaration: generatedRunner.declaration must be in the directory of runnerEntrypoint',
    );
  if (config.generatedRunner?.environment !== undefined) {
    if (!isValidEnvironmentName(config.generatedRunner.environment)) {
      throw new Error(
        `Invalid generatedRunner.environment: ${JSON.stringify(config.generatedRunner.environment)}`,
      );
    }
    const projectEnvironment = resolveReleaseObservationIdentity(
      config.project,
    )?.environment;
    if (
      projectEnvironment !== undefined &&
      projectEnvironment !== config.generatedRunner.environment
    ) {
      throw new Error(
        `generatedRunner.environment (${config.generatedRunner.environment}) disagrees with project environment (${projectEnvironment})`,
      );
    }
  }
  const componentGraph = config.componentGraph
    ? withManagedApplicationGates(
        ComponentGraphSchema.parse(
          inferComponentOutputs(config.componentGraph, config.project.processes),
        ),
        config.project,
      )
    : undefined;
  if (componentGraph) {
    const commands = config.project.componentCommands;
    if (!commands) {
      throw new Error('componentGraph requires componentCommands in the release project');
    }
    if (config.project.database && componentGraph.databaseInputs.length === 0) {
      throw new Error('Database-enabled release requires component databaseInputs');
    }
    const graphGates = new Set([
      ...componentGraph.universalGates,
      ...componentGraph.components.flatMap((component) => component.gates),
    ]);
    const graphBuilds = new Set(
      componentGraph.components.flatMap((component) => component.builds),
    );
    const graphProbes = new Set([
      ...componentGraph.universalProbes,
      ...componentGraph.components.flatMap((component) => component.probes),
    ]);
    const graphProcesses = new Set(
      componentGraph.components.flatMap((component) => component.processes),
    );
    const graphComponents = new Set(
      componentGraph.components.map((component) => component.id),
    );
    const assertKnown = (
      values: Set<string>,
      known: Set<string>,
      label: string,
    ): void => {
      for (const value of values) {
        if (!known.has(value)) throw new Error(`Unknown component ${label}: ${value}`);
      }
    };
    assertKnown(graphGates, new Set(Object.keys(commands.gates)), 'gate');
    assertKnown(graphBuilds, new Set(Object.keys(commands.builds)), 'build');
    assertEveryCommandIsReached(commands, graphGates, graphBuilds);
    assertNoGateRunsTwice(commands);
    assertKnown(
      graphProbes,
      new Set(config.project.probes.map((probe) => probe.id)),
      'probe',
    );
    assertKnown(
      graphProcesses,
      new Set(config.project.processes.map((process) => process.name)),
      'process',
    );
    const projectProcesses = new Set(
      config.project.processes.map((process) => process.name),
    );
    for (const process of projectProcesses) {
      if (!graphProcesses.has(process)) {
        throw new Error(`Component graph does not own project process: ${process}`);
      }
    }
    for (const provider of config.project.buildInputs) {
      assertKnown(new Set(provider.components), graphComponents, 'build input component');
      assertKnown(
        new Set(provider.builds ?? []),
        new Set(Object.keys(commands.builds)),
        'build input build',
      );
    }
    if (config.project.content) {
      assertKnown(
        new Set(config.project.content.components),
        graphComponents,
        'content component',
      );
      assertKnown(
        new Set(config.project.content.buildInputProviderIds ?? []),
        new Set(config.project.buildInputs.map((provider) => provider.id)),
        'content build input provider',
      );
    }
    for (const component of componentGraph.components) {
      if (component.processes.length > 0 && component.outputs.length === 0) {
        throw new Error(
          `Component ${component.id} owns processes but declares no runtime outputs`,
        );
      }
      for (const processName of component.processes) {
        const releaseProcess = config.project.processes.find(
          (candidate) => candidate.name === processName,
        );
        if (!releaseProcess) continue;
        const declared = [...releaseProcess.outputs].sort();
        const owned = [...component.outputs].sort();
        if (
          declared.length !== owned.length ||
          declared.some((output, index) => output !== owned[index])
        ) {
          throw new Error(
            `Component outputs differ from process declaration: ${processName}`,
          );
        }
      }
    }
    for (const probe of config.project.probes) {
      if (probe.process && !projectProcesses.has(probe.process)) {
        throw new Error(`Probe ${probe.id} uses unknown process: ${probe.process}`);
      }
    }
  }
  const transport = config.transport
    ? { default: OperatorDeployModeSchema.parse(config.transport.default) }
    : undefined;
  const releaseTransition =
    config.releaseTransition === undefined
      ? undefined
      : defineReleaseTransitionDeclaration(config.releaseTransition);
  return {
    project: config.project,
    projectRoot: config.projectRoot,
    artifactRoot: config.artifactRoot,
    runnerEntrypoint: config.runnerEntrypoint,
    ...(config.generatedRunner
      ? {
          generatedRunner: {
            declaration: config.generatedRunner.declaration,
            program: config.generatedRunner.program,
            ...(config.generatedRunner.environment !== undefined
              ? { environment: config.generatedRunner.environment }
              : {}),
            ...(config.generatedRunner.appTree !== undefined
              ? { appTree: config.generatedRunner.appTree }
              : {}),
          },
        }
      : {}),
    ...(componentGraph ? { componentGraph } : {}),
    ...(transport ? { transport } : {}),
    ...(config.siteAddresses
      ? {
          siteAddresses: { retiredAddresses: [...config.siteAddresses.retiredAddresses] },
        }
      : {}),
    ...(releaseTransition ? { releaseTransition } : {}),
    ...(config.operatorStateRoot === undefined
      ? {}
      : { operatorStateRoot: config.operatorStateRoot }),
  };
}
