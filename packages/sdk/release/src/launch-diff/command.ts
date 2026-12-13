import path from 'node:path';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  bindReleaseProject,
  type ReleaseProject,
  type RepositoryReleaseProject,
} from '../contract/project.ts';
import { readThisNodeDeploymentFacts } from '../deployment/node-facts.ts';
import {
  deploymentIdentityOf,
  type ReleaseNodeBindingContext,
  readDeploymentBinding,
} from '../release/project-node-binding.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import { askNodeDeploymentFacts, type NodeAsk } from '../transports/node-ask.ts';
import {
  LAUNCH_DIFF_EXIT_CODES,
  LAUNCH_DIFF_REPORT_SCHEMA,
  type LaunchDiffReport,
  LaunchDiffReportSchema,
} from './contract.ts';
import { extractDesiredLaunchDefinitions } from './desired.ts';
import { diffLaunchDefinitions } from './diff.ts';
import { formatLaunchDiffReport } from './format.ts';
import { parseLegacyProcessDump } from './legacy-dump.ts';
import type { LaunchPathContext } from './normalize-paths.ts';
import {
  type LiveSystemdReadResult,
  type ReadLiveSystemdOptions,
  readLiveSystemdLaunchUnits,
} from './read-live.ts';

const MAX_LEGACY_DUMP_BYTES = 4 * 1_048_576;

export const LAUNCH_DIFF_USAGE = [
  'Usage: devkit-release launch-diff [options] [-e <env>]',
  '',
  'Compare declared process launch definitions against the live node before release (read-only).',
  '',
  '  --json                  emit a machine-readable launch-diff-report/v1 JSON document',
  '  --legacy-dump <file>    compare against a legacy process-manager JSON snapshot instead of systemd',
  '  --local                 query systemd on this machine without SSH',
  '  -h, --help              show this help',
  '',
  'Exit codes:',
  '  0  unchanged  live launch matches the release declaration',
  '  2  changed    one or more launch fields or processes differ',
  '  3  unknown    node unreachable or a live process definition could not be read',
].join('\n');

export interface LaunchDiffOptions {
  readonly json: boolean;
  readonly help: boolean;
  readonly local: boolean;
  readonly legacyDumpPath?: string | undefined;
}

export function parseLaunchDiffArgs(args: readonly string[]): LaunchDiffOptions {
  let json = false;
  let help = false;
  let local = false;
  let legacyDumpPath: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--local') {
      local = true;
    } else if (token === '--legacy-dump') {
      const next = args[index + 1];
      if (!next || next.startsWith('-')) {
        throw new ReleaseUsageError(
          '--legacy-dump requires a path to a JSON file',
          LAUNCH_DIFF_USAGE,
        );
      }
      legacyDumpPath = next;
      index += 1;
    } else if (token.startsWith('--legacy-dump=')) {
      const value = token.slice('--legacy-dump='.length);
      if (value === '') {
        throw new ReleaseUsageError(
          '--legacy-dump requires a path to a JSON file',
          LAUNCH_DIFF_USAGE,
        );
      }
      legacyDumpPath = value;
    } else {
      throw new ReleaseUsageError(
        `unknown launch-diff option: ${token}`,
        LAUNCH_DIFF_USAGE,
      );
    }
  }

  return { json, help, local, legacyDumpPath };
}

export interface EvaluateLaunchDiffInput {
  readonly project: RepositoryReleaseProject | ReleaseProject;
  readonly projectRoot: string;
  readonly legacyDumpPath?: string | undefined;
  readonly local?: boolean | undefined;
  readonly node?: ReleaseNodeBindingContext | undefined;
  readonly readLiveUnits?:
    | ((input: ReadLiveSystemdOptions) => Promise<LiveSystemdReadResult>)
    | undefined;
}

function unknownReport(input: {
  readonly projectId: string;
  readonly environment: string | null;
  readonly source: LaunchDiffReport['source'];
  readonly target: string;
  readonly reason: string;
}): LaunchDiffReport {
  return LaunchDiffReportSchema.parse({
    schema: LAUNCH_DIFF_REPORT_SCHEMA,
    projectId: input.projectId,
    environment: input.environment,
    source: input.source,
    target: input.target,
    outcome: 'unknown',
    exitCode: LAUNCH_DIFF_EXIT_CODES.unknown,
    processes: [],
    reason: input.reason,
  });
}

function projectPathContext(
  project: RepositoryReleaseProject | ReleaseProject,
): LaunchPathContext {
  const runtimeRoot =
    'runtimeRoot' in project && typeof project.runtimeRoot === 'string'
      ? project.runtimeRoot
      : undefined;
  return runtimeRoot
    ? { runtimeRoot, stateRoot: path.posix.join(runtimeRoot, 'state') }
    : {};
}

async function resolveBoundLocalProject(
  project: RepositoryReleaseProject | ReleaseProject,
  nodeContext: ReleaseNodeBindingContext,
): Promise<RepositoryReleaseProject | ReleaseProject> {
  if ('runtimeRoot' in project && 'environmentFile' in project) {
    return project;
  }
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity) return project;
  try {
    const answer = await readThisNodeDeploymentFacts({
      identity,
      environmentLink: project.environmentLink,
      ...(nodeContext.targetRoot !== undefined
        ? { targetRoot: nodeContext.targetRoot }
        : {}),
    });
    return bindReleaseProject(project, {
      ...answer.facts,
      runtimeRoot: answer.deploymentRoot,
    });
  } catch (error) {
    // tolerates: local systemd inspection still runs without a node profile when systemd units can be read directly.
    void error;
    return project;
  }
}

/**
 * Evaluate the pre-release launch diff for a project against a legacy JSON dump, local systemd,
 * or a bound remote node over read-only SSH.
 */
export async function evaluateLaunchDiff(
  input: EvaluateLaunchDiffInput,
): Promise<LaunchDiffReport> {
  const identity = resolveReleaseObservationIdentity(input.project);
  const environment = identity?.environment ?? null;
  const projectId = input.project.id;

  if (input.legacyDumpPath !== undefined) {
    const resolvedDump = path.resolve(input.projectRoot, input.legacyDumpPath);
    let rawDump: unknown;
    try {
      const text = await readBoundedRegularFile(resolvedDump, MAX_LEGACY_DUMP_BYTES);
      rawDump = JSON.parse(text);
    } catch (error) {
      return unknownReport({
        projectId,
        environment,
        source: 'legacy-dump',
        target: input.legacyDumpPath,
        reason: `unable to read legacy launch dump ${input.legacyDumpPath}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const pathContext = projectPathContext(input.project);
    let liveDefinitions: ReturnType<typeof parseLegacyProcessDump>;
    try {
      liveDefinitions = parseLegacyProcessDump(rawDump, pathContext);
    } catch (error) {
      return unknownReport({
        projectId,
        environment,
        source: 'legacy-dump',
        target: input.legacyDumpPath,
        reason: `invalid legacy launch dump ${input.legacyDumpPath}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const {
      definitions: desired,
      nodeManagedEnvNames,
      nodeManagedLauncherProcesses,
    } = extractDesiredLaunchDefinitions(input.project);
    const evaluated = diffLaunchDefinitions(liveDefinitions, desired, {
      nodeManagedEnvNames,
      nodeManagedLauncherProcesses,
    });
    return LaunchDiffReportSchema.parse({
      schema: LAUNCH_DIFF_REPORT_SCHEMA,
      projectId,
      environment,
      source: 'legacy-dump',
      target: input.legacyDumpPath,
      outcome: evaluated.outcome,
      exitCode: evaluated.exitCode,
      processes: evaluated.processes,
    });
  }

  const nodeContext = input.node ?? {};
  const isLocal = input.local === true;
  let activeProject: RepositoryReleaseProject | ReleaseProject = input.project;
  let nodeAsk: NodeAsk = { mode: 'local' };
  let source: 'systemd-local' | 'systemd-ssh' = 'systemd-local';
  let targetLabel = 'local';

  if (isLocal) {
    activeProject = await resolveBoundLocalProject(input.project, nodeContext);
  } else {
    source = 'systemd-ssh';
    let bindingNode: string;
    try {
      const resolvedIdentity = deploymentIdentityOf(input.project);
      const binding = await readDeploymentBinding(resolvedIdentity, nodeContext);
      bindingNode = binding.node;
    } catch (error) {
      return unknownReport({
        projectId,
        environment,
        source,
        target: 'unbound',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    targetLabel = bindingNode;
    nodeAsk = {
      mode: 'ssh',
      sshHost: bindingNode,
      ...(input.project.sshAgent ? { sshAgent: input.project.sshAgent } : {}),
    };
    try {
      const resolvedIdentity = deploymentIdentityOf(input.project);
      const answer = await (nodeContext.askNode ?? askNodeDeploymentFacts)({
        identity: resolvedIdentity,
        environmentLink: input.project.environmentLink,
        node: nodeAsk,
        cwd: input.projectRoot,
      });
      activeProject = bindReleaseProject(input.project, {
        ...answer.facts,
        runtimeRoot: answer.deploymentRoot,
      });
    } catch (error) {
      return unknownReport({
        projectId,
        environment,
        source,
        target: targetLabel,
        reason: `node ${targetLabel} is unreachable: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const {
    definitions: desired,
    nodeManagedEnvNames,
    nodeManagedLauncherProcesses,
  } = extractDesiredLaunchDefinitions(activeProject);
  const unreadable = new Map<
    string,
    { readonly unit: string | null; readonly reason: string }
  >();
  const unitRequests: Array<{ processName: string; unit: string }> = [];

  for (const definition of desired) {
    if (definition.unit === null) {
      unreadable.set(definition.processName, {
        unit: null,
        reason: `process ${definition.processName} declares no systemd unit binding`,
      });
    } else {
      unitRequests.push({ processName: definition.processName, unit: definition.unit });
    }
  }

  const readLive = input.readLiveUnits ?? readLiveSystemdLaunchUnits;
  const liveResult =
    unitRequests.length === 0
      ? { definitions: [], unreadable: new Map() }
      : await readLive({
          units: unitRequests,
          node: nodeAsk,
          cwd: input.projectRoot,
          pathContext: projectPathContext(activeProject),
        });

  for (const [processName, detail] of liveResult.unreadable) {
    unreadable.set(processName, detail);
  }

  const evaluated = diffLaunchDefinitions(liveResult.definitions, desired, {
    nodeManagedEnvNames,
    nodeManagedLauncherProcesses,
    unreadableProcesses: unreadable,
  });

  return LaunchDiffReportSchema.parse({
    schema: LAUNCH_DIFF_REPORT_SCHEMA,
    projectId,
    environment,
    source,
    target: targetLabel,
    outcome: evaluated.outcome,
    exitCode: evaluated.exitCode,
    processes: evaluated.processes,
  });
}

/** Run the `devkit-release launch-diff` CLI command and return its exit code (`0`, `2`, or `3`). */
export async function runLaunchDiffCommand(input: {
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly args: readonly string[];
  readonly write: (line: string) => void;
  readonly node: ReleaseNodeBindingContext;
  readonly readLiveUnits?:
    | ((input: ReadLiveSystemdOptions) => Promise<LiveSystemdReadResult>)
    | undefined;
}): Promise<number> {
  const options = parseLaunchDiffArgs(input.args);
  if (options.help) {
    input.write(LAUNCH_DIFF_USAGE);
    return 0;
  }
  const report = await evaluateLaunchDiff({
    project: input.config.project,
    projectRoot: input.config.projectRoot,
    legacyDumpPath: options.legacyDumpPath,
    local: options.local || input.config.transport?.default === 'local',
    node: input.node,
    ...(input.readLiveUnits ? { readLiveUnits: input.readLiveUnits } : {}),
  });
  input.write(
    options.json ? JSON.stringify(report, null, 2) : formatLaunchDiffReport(report),
  );
  return report.exitCode;
}
