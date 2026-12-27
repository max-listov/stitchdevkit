import { RELEASE_STATE_ROOT_ENV } from '../../../src/application-state-root.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';
import { RELEASE_GATE_HANDOFF_DIR_ENV } from '../../../src/release-gate-handoff.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import { TRAFFIC_SWITCH_ADDRESS_ENV } from '../traffic-switch/node-layout.ts';
import {
  RELEASE_IDENTITY_FILE_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_SHA_ENV,
} from './environment.ts';
import { isCanonicalRelativePosixPath, posixPathsOverlap } from './paths.ts';
import { previousBuildAssetsManifestPath } from './previous-build-assets-contract.ts';
import type { ProjectIssueSink, ReleaseProjectBase } from './project-validation-types.ts';
import { STATIC_SUPERVISOR_ID } from './static-site-contract.ts';

/**
 * A port in a start argument, when the node is the one issuing ports.
 *
 * `next start -p 3060` and `PORT=3060` are two statements of one fact, and the
 * argument is the older and the louder: it wins over the variable, so the moment a
 * node issues the port, the registry owns one number and the process listens on
 * another. Everything reports success — the reservation is filed, the route points
 * at it, the process is up — and the only thing that is wrong is the answer.
 *
 * Both spellings are caught, because both are the same mistake: a flag with the
 * number beside it or joined to it, and a bare number that is one.
 */
function portLikeArguments(args: readonly string[]): string[] {
  const found: string[] = [];
  for (const [index, argument] of args.entries()) {
    const joined = argument.match(/^(?:-p|--port)[=:](\d{1,5})$/);
    if (joined) {
      found.push(argument);
      continue;
    }
    if (/^(?:-p|--port)$/.test(argument)) {
      const next = args[index + 1];
      if (next !== undefined && /^\d{1,5}$/.test(next)) found.push(`${argument} ${next}`);
      continue;
    }
    const previous = args[index - 1];
    if (previous !== undefined && /^(?:-p|--port)$/.test(previous)) continue;
    if (/^\d{2,5}$/.test(argument) && Number(argument) >= 1 && Number(argument) <= 65_535)
      found.push(argument);
  }
  return found;
}

interface ProcessIssue {
  code: 'custom';
  path: PropertyKey[];
  message: string;
}

/** Names whose value the engine or the node supplies to a specific process; a declared fixed value may not take one. */
function suppliedEnvironmentNamesForProcess(
  project: ReleaseProjectBase,
  process: ReleaseProjectBase['processes'][number],
): Set<string> {
  return new Set<string>([
    RELEASE_SHA_ENV,
    RELEASE_ROOT_ENV,
    RELEASE_STATE_ROOT_ENV,
    RELEASE_IDENTITY_FILE_ENV,
    RELEASE_GATE_HANDOFF_DIR_ENV,
    TRAFFIC_SWITCH_ADDRESS_ENV,
    ...process.stateRootEnv,
    ...Object.keys(process.statePathsEnv),
    ...process.portEnv,
    ...(project.environmentNames?.database ?? []),
  ]);
}

/**
 * What a process declaration says that cannot hold: a fixed value under a name the
 * engine or the node supplies, or conflicting exclusive resource ownership.
 */
function processDeclarationIssues(project: ReleaseProjectBase): ProcessIssue[] {
  const systemd = project.processSupervisor.runtimeBindings?.kind === 'systemd';
  const issues: ProcessIssue[] = [];
  for (const [index, process] of project.processes.entries()) {
    const supplied = suppliedEnvironmentNamesForProcess(project, process);
    if (systemd && process.osIdentity)
      issues.push({
        code: 'custom',
        path: ['processes', index, 'osIdentity'],
        message: 'managed units use boot.user and boot.group instead of osIdentity',
      });
    if (process.exclusiveResource !== undefined) {
      if (
        project.processActivation.targetBindingStrategy === 'zero-downtime' &&
        process.singleInstance === undefined
      )
        issues.push({
          code: 'custom',
          path: ['processActivation', 'targetBindingStrategy'],
          message: `process ${process.name} holds the exclusive resource ${process.exclusiveResource}: a zero-downtime handoff starts a generation beside its predecessor, and only one may hold it. Declare singleInstance on its role, so the node's switch pauses its requests while it restarts in place, or release it disruptive`,
        });
      const holder = project.processes.findIndex(
        (other) => other.exclusiveResource === process.exclusiveResource,
      );
      if (holder !== index)
        issues.push({
          code: 'custom',
          path: ['processes', index, 'exclusiveResource'],
          message: `processes ${project.processes[holder]?.name} and ${process.name} both hold the exclusive resource ${process.exclusiveResource}: one resource has one holder`,
        });
    }
    for (const name of Object.keys(process.environment ?? {}))
      if (supplied.has(name))
        issues.push({
          code: 'custom',
          path: ['processes', index, 'environment', name],
          message: `process ${process.name} declares a fixed ${name}, a name whose value the engine or the node supplies`,
        });
  }
  return issues;
}

/** The names the project's processes carry. */
export function declaredProcessNames(project: ReleaseProjectBase): Set<string> {
  return new Set(project.processes.map((process) => process.name));
}

/** What a process declaration says that cannot hold, and a port the node issues that an argument also carries. */
export function validateProcessDeclarations(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  for (const issue of processDeclarationIssues(project)) ctx.addIssue({ ...issue });
  const servesFiles = project.processSupervisor.id === STATIC_SUPERVISOR_ID;
  if (servesFiles && project.processes.length > 0)
    ctx.addIssue({
      code: 'custom',
      path: ['processes'],
      message: `static-supervisor-runs-nothing: the static supervisor serves files and starts no process, and the project declares ${project.processes.map((process) => process.name).join(', ')}. A project that runs a process declares the supervisor that runs it.`,
    });
  if (servesFiles && project.database)
    ctx.addIssue({
      code: 'custom',
      path: ['database'],
      message:
        'static-supervisor-has-no-database: a site of files reads no database, so there is nothing for a migration to keep in step with; the application that owns the database declares it',
    });
  if (!servesFiles && project.processes.length === 0)
    ctx.addIssue({
      code: 'custom',
      path: ['processes'],
      message:
        'release project declares no process: a supervisor that runs processes needs at least one, and a project whose release is files a node serves declares the static supervisor',
    });
  for (const [index, process] of project.processes.entries()) {
    if (process.portEnv.length === 0) continue;
    const carried = portLikeArguments(process.args ?? []);
    if (carried.length === 0) continue;
    ctx.addIssue({
      code: 'custom',
      path: ['processes', index, 'args'],
      message: `process ${process.name} reads its port from ${process.portEnv.join(', ')} and is started with ${carried.join(', ')}: the argument outlives the variable, so the node would own one port and the process would listen on another. Remove the argument — the port arrives in ${process.portEnv[0]}.`,
    });
  }
}

/** The stop order the processes declare must exist, and each name and runtime state path has one owner. */
export function validateProcessRuntime(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  try {
    processStopWaves(project.processes, new Set());
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: ['processes'],
      message: error instanceof Error ? error.message : String(error),
    });
  }
  const processNames = new Set<string>();
  const runtimeStatePaths = new Set<string>();
  for (const process of project.processes) {
    if (processNames.has(process.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['processes'],
        message: `release process name must be unique: ${process.name}`,
      });
    }
    processNames.add(process.name);
    for (const runtimeStatePath of process.runtimeStatePaths) {
      if (runtimeStatePaths.has(runtimeStatePath)) {
        ctx.addIssue({
          code: 'custom',
          path: ['processes'],
          message: `runtime state path must be owned by one process: ${runtimeStatePath}`,
        });
      }
      runtimeStatePaths.add(runtimeStatePath);
      const owner = process.outputs.find((output) =>
        runtimeStatePath.startsWith(`${output}/`),
      );
      if (!owner) {
        ctx.addIssue({
          code: 'custom',
          path: ['processes'],
          message: `runtime state path must be nested inside a process output: ${runtimeStatePath}`,
        });
      }
      if (
        process.executable === runtimeStatePath ||
        process.executable.startsWith(`${runtimeStatePath}/`)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['processes'],
          message: `process executable cannot be runtime state: ${runtimeStatePath}`,
        });
      }
    }
  }
  validatePreviousBuildAssets(project, ctx);
}

/**
 * A directory whose previous files a release keeps is a part of one of the process's outputs (the
 * build writes it, the release hashes it), and none of it is runtime state, which is the release's
 * own and leaves the output tree as a link.
 */
function validatePreviousBuildAssets(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const normalizeRelative = (value: string) =>
    normalizePosixPath(value).replace(/\/+$/, '');
  const runtimeStatePaths = project.processes.flatMap((process) =>
    process.runtimeStatePaths.map((entry) => ({
      raw: entry,
      normalized: normalizeRelative(entry),
    })),
  );
  const executables = project.processes.map((process) =>
    normalizeRelative(process.executable),
  );
  const declared: string[] = [];
  for (const process of project.processes) {
    for (const assets of process.previousBuildAssets ?? []) {
      const issue = (message: string) =>
        ctx.addIssue({ code: 'custom', path: ['processes'], message });
      if (!isCanonicalRelativePosixPath(assets)) {
        issue(`previous build assets path must be canonical relative POSIX: ${assets}`);
        continue;
      }
      const manifestPath = previousBuildAssetsManifestPath(assets);
      if (declared.includes(assets))
        issue(`previous build assets must be declared by one process: ${assets}`);
      else {
        const overlapping = declared.find(
          (existing) =>
            posixPathsOverlap(existing, assets) ||
            posixPathsOverlap(existing, manifestPath) ||
            posixPathsOverlap(previousBuildAssetsManifestPath(existing), assets),
        );
        if (overlapping !== undefined)
          issue(
            `previous build assets cannot overlap another declaration or its manifest: ${assets}, ${overlapping}`,
          );
      }
      declared.push(assets);
      if (!process.outputs.some((output) => assets.startsWith(`${output}/`)))
        issue(`previous build assets must be nested inside a process output: ${assets}`);
      const state = runtimeStatePaths.find(
        (entry) =>
          posixPathsOverlap(entry.normalized, assets) ||
          posixPathsOverlap(entry.normalized, manifestPath),
      );
      if (state !== undefined)
        issue(
          `previous build assets cannot overlap runtime state: ${assets}, ${state.raw}`,
        );
      if (
        executables.some(
          (executable) =>
            posixPathsOverlap(executable, assets) ||
            posixPathsOverlap(executable, manifestPath),
        )
      )
        issue(`process executable cannot be previous build assets: ${assets}`);
    }
  }
}

/** One runtime state path may not sit inside another. */
export function validateRuntimeStatePathOverlap(
  project: ReleaseProjectBase,
  ctx: ProjectIssueSink,
): void {
  const runtimeStatePaths = new Set(
    project.processes.flatMap((process) => process.runtimeStatePaths),
  );
  const sortedRuntimeStatePaths = [...runtimeStatePaths].sort();
  for (const [index, runtimeStatePath] of sortedRuntimeStatePaths.entries()) {
    for (const candidate of sortedRuntimeStatePaths.slice(index + 1)) {
      if (candidate.startsWith(`${runtimeStatePath}/`)) {
        ctx.addIssue({
          code: 'custom',
          path: ['processes'],
          message: `runtime state paths cannot overlap: ${runtimeStatePath}, ${candidate}`,
        });
      }
    }
  }
}
