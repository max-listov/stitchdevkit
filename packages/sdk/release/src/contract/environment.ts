import path from 'node:path';
import { RELEASE_STATE_ROOT_ENV } from '../../../src/application-state-root.ts';
import { RELEASE_GATE_HANDOFF_DIR_ENV } from '../../../src/release-gate-handoff.ts';
import { systemdWireServiceSocketPath } from '../node/service/systemd-wire-services.ts';
import { wireServiceSocketPath } from '../node/service/wire-service-socket.ts';
import type { ReleaseCommand } from './command-schema.ts';
import {
  barePortEnvironmentName,
  isScopedPortVariableKey,
  scopedPortVariableKey,
} from './port-variable.ts';
import type { ReleaseProject, RepositoryReleaseProject } from './project.ts';
import { CANONICAL_RELEASE_ENV_NAMES } from './release-environment-prefix.ts';
import { resolveStatePaths } from './state-path.ts';
import { resolveProcessWireServices } from './wire-kit.ts';
import type { WireService } from './wire-service-contract.ts';

export const RELEASE_SHA_ENV = CANONICAL_RELEASE_ENV_NAMES.sha;
export const RELEASE_ROOT_ENV = CANONICAL_RELEASE_ENV_NAMES.root;
export const RELEASE_IDENTITY_FILE_ENV = CANONICAL_RELEASE_ENV_NAMES.identityFile;
export const MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH =
  '.release/managed-application-runtime-passport.json';
export const CANDIDATE_GATE_HANDOFF_DIRECTORY = 'candidate-handoff';

const RELEASE_BINDING_ENVIRONMENT_NAMES: readonly string[] = [
  RELEASE_SHA_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_STATE_ROOT_ENV,
  RELEASE_IDENTITY_FILE_ENV,
  RELEASE_GATE_HANDOFF_DIR_ENV,
];

/** Whether `project` declares at least one gate that reads the product database. */
function projectDeclaresDatabaseGates(
  project: Pick<RepositoryReleaseProject, 'componentCommands'>,
): boolean {
  return Object.values(project.componentCommands?.gates ?? {}).some((gate) =>
    gate.reads?.includes('database'),
  );
}

/** The revision-bound directory carrying database-gate artifacts into candidate activation. */
export function candidateGateHandoffDirectoryFor(
  runtimeRoot: string,
  sha: string,
): string {
  return path.join(path.resolve(runtimeRoot), CANDIDATE_GATE_HANDOFF_DIRECTORY, sha);
}
const RELEASE_BINDING_ENVIRONMENT_NAME_SET = new Set<string>(
  RELEASE_BINDING_ENVIRONMENT_NAMES,
);

/**
 * What the node binds a release to: its revision, its place, and its ports.
 *
 * The ports are here rather than on the project because they are not the
 * repository's to state. A repository declares the *name* it reads a port from;
 * the node decides the number and files ownership of it. Keeping the two apart
 * is what makes a reservation authoritative — a rollback of code cannot move a
 * port, because the code never held one.
 */
export interface ReleaseBinding {
  sha: string;
  releaseRoot: string;
  stateRoot: string;
  /** Values the node issued for declared port names; absent means it issued none. */
  issuedPorts?: Readonly<Record<string, string>> | undefined;
  /**
   * Values for the database names this project declared, when the node issued
   * this deployment a database of its own.
   *
   * Project-wide rather than per-process, unlike a port: listening is a property
   * of a role, and the database a deployment talks to is a property of the
   * deployment. Absent means the deployment keeps the database it was pointed
   * at, which is what every deployment did before ephemeral ones had their own.
   */
  issuedDatabase?: Readonly<Record<string, string>> | undefined;
}

/**
 * The private runtime file as one operation read it: frozen values that runtime commands,
 * capabilities and supervised processes receive. Build inputs and gates never receive it.
 */
export type PrivateRuntimeEnvironment = Readonly<Record<string, string>>;

/** Either the repository half or a node-bound release project accepted by environment builders. */
type ReleaseEnvironmentProject = RepositoryReleaseProject | ReleaseProject;

/** Resolve the runtime target / role id owning `processName` within `project`, if known. */
function resolveProcessTargetId(
  project: Pick<
    RepositoryReleaseProject,
    'managedApplicationRuntime' | 'runtimeManifest' | 'processSupervisor'
  >,
  processName: string,
): string | undefined {
  const role = project.managedApplicationRuntime?.roles.find(
    (entry) => entry.processName === processName,
  );
  if (role) return role.id;
  const targets = project.runtimeManifest?.targets ?? [];
  const systemdUnit =
    project.processSupervisor.runtimeBindings?.kind === 'systemd'
      ? project.processSupervisor.runtimeBindings.processes[processName]?.unit
      : undefined;
  if (systemdUnit !== undefined) {
    const systemdTarget = targets.find(
      (target) => target.kind === 'systemd' && target.unit === systemdUnit,
    );
    if (systemdTarget) return systemdTarget.id;
  }
  return undefined;
}

/** Whether `project.environmentNames.ports` carries scoped keys (`<target>:<variable>`) for `variable`. */
function hasScopedPortKeyForVariable(
  project: Pick<RepositoryReleaseProject, 'environmentNames'>,
  variable: string,
): boolean {
  return (project.environmentNames?.ports ?? []).some(
    (key) => isScopedPortVariableKey(key) && barePortEnvironmentName(key) === variable,
  );
}

/**
 * Resolve the node-issued port value for `processName` and bare environment variable `variable`.
 *
 * Uses `<targetId>:<variable>` first when the process belongs to a declared role/target. Falls back
 * to the bare `<variable>` key only when the project declares no target-scoped keys for `variable`
 * (checked against `project.environmentNames.ports` rather than `project.processes.length`, because
 * `generationProject()` narrows `project.processes` to a single process).
 */
export function resolveIssuedPortForProcess(
  project: Pick<
    RepositoryReleaseProject,
    | 'environmentNames'
    | 'managedApplicationRuntime'
    | 'runtimeManifest'
    | 'processSupervisor'
  >,
  processName: string,
  variable: string,
  issuedPorts: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (!issuedPorts) return undefined;
  const targetId = resolveProcessTargetId(project, processName);
  if (targetId !== undefined) {
    const scoped = issuedPorts[scopedPortVariableKey(targetId, variable)];
    if (scoped !== undefined) return scoped;
  }
  if (hasScopedPortKeyForVariable(project, variable)) return undefined;
  return issuedPorts[variable];
}

export function getReleaseEnvironment(
  project: ReleaseEnvironmentProject,
  input: ReleaseBinding,
): Record<string, string> {
  const environment: Record<string, string> = {
    [RELEASE_SHA_ENV]: input.sha,
    [RELEASE_ROOT_ENV]: input.releaseRoot,
    [RELEASE_STATE_ROOT_ENV]: input.stateRoot,
  };
  const databaseNames = project.environmentNames?.database ?? [];
  for (const name of databaseNames) {
    const issued = input.issuedDatabase?.[name];
    if (issued !== undefined) environment[name] = issued;
  }
  const seenStatePaths = new Map<string, string>();
  const ambiguousStatePaths = new Set<string>();
  for (const process of project.processes) {
    for (const name of process.stateRootEnv) environment[name] = input.stateRoot;
    for (const [name, value] of Object.entries(
      resolveStatePaths(input.stateRoot, process.statePathsEnv),
    )) {
      if (
        RELEASE_BINDING_ENVIRONMENT_NAME_SET.has(name) ||
        project.processes.some(
          (entry) => entry.stateRootEnv.includes(name) || entry.portEnv.includes(name),
        ) ||
        databaseNames.includes(name)
      ) {
        throw new Error(
          `State path environment collides with a reserved binding: ${name}`,
        );
      }
      const existing = seenStatePaths.get(name);
      if (existing !== undefined && existing !== value) {
        ambiguousStatePaths.add(name);
        delete environment[name];
      } else if (!ambiguousStatePaths.has(name)) {
        seenStatePaths.set(name, value);
        environment[name] = value;
      }
    }
    /*
     * A name the node issued nothing for keeps whatever the deployment already
     * arranges for it. That is the same rule the runtime root follows: a project
     * that brought its own placement keeps it, and the registry records
     * ownership rather than moving a live deployment.
     *
     * When multiple roles share one port variable name (`backend:PORT`, `frontend:PORT`),
     * no single project-wide value exists; per-process bindings resolve each role's own port.
     */
    for (const name of process.portEnv) {
      if (hasScopedPortKeyForVariable(project, name)) continue;
      const issued = input.issuedPorts?.[name];
      if (issued !== undefined) environment[name] = issued;
    }
  }
  return environment;
}

export function getReleaseProcessEnvironment(
  project: ReleaseEnvironmentProject,
  input: ReleaseBinding,
): Record<string, string> {
  const environment = getReleaseEnvironment(project, input);
  if (project.managedApplicationRuntime) {
    environment[RELEASE_IDENTITY_FILE_ENV] = path.join(
      input.releaseRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
  }
  if (projectDeclaresDatabaseGates(project)) {
    environment[RELEASE_GATE_HANDOFF_DIR_ENV] = candidateGateHandoffDirectoryFor(
      path.dirname(input.stateRoot),
      input.sha,
    );
  }
  return environment;
}

/** The services a process serves (both process-level and systemd managed boot bindings), paired with each canonical socket path. */
function processWireServiceBindings(
  project: ReleaseEnvironmentProject,
  releaseProcess: ReleaseEnvironmentProject['processes'][number],
  input: ReleaseBinding,
): Array<{ service: WireService; socketPath: string }> {
  const entries: Array<{ service: WireService; socketPath: string }> = [];
  for (const service of resolveProcessWireServices(
    { releaseRoot: input.releaseRoot },
    releaseProcess,
  )) {
    entries.push({
      service,
      socketPath: wireServiceSocketPath({
        ...input,
        process: releaseProcess.name,
        service,
      }),
    });
  }
  if (project.processSupervisor.runtimeBindings?.kind === 'systemd') {
    const binding =
      project.processSupervisor.runtimeBindings.processes[releaseProcess.name];
    const bootServices = binding?.boot?.wireServices;
    if (binding && bootServices && bootServices.length > 0) {
      for (const service of resolveProcessWireServices(
        { releaseRoot: input.releaseRoot },
        { ...releaseProcess, wireServices: bootServices },
      )) {
        entries.push({
          service,
          socketPath: systemdWireServiceSocketPath({ unit: binding.unit, service }),
        });
      }
    }
  }
  return entries;
}

/** Every name a process binding may carry: the engine's own, the process's declared ones and the project's issued ones. */
function bindingEnvironmentNames(
  project: ReleaseEnvironmentProject,
  releaseProcess: ReleaseEnvironmentProject['processes'][number],
  input: ReleaseBinding,
): Set<string> {
  return new Set<string>([
    ...CANONICAL_RELEASE_ENV_NAMES.all,
    ...releaseProcess.stateRootEnv,
    ...Object.keys(releaseProcess.statePathsEnv),
    ...releaseProcess.portEnv,
    ...Object.keys(releaseProcess.environment ?? {}),
    ...processWireServiceBindings(project, releaseProcess, input).map(
      ({ service }) => service.socketEnvironment,
    ),
    ...(project.environmentNames?.database ?? []),
  ]);
}

export function getReleaseProcessBindingEnvironment(
  project: ReleaseEnvironmentProject,
  processName: string,
  input: ReleaseBinding,
): Record<string, string> {
  const releaseProcess = project.processes.find(
    (candidate) => candidate.name === processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${processName}`);
  const wireBindings = processWireServiceBindings(project, releaseProcess, input);
  const names = bindingEnvironmentNames(project, releaseProcess, input);
  const processPorts: Record<string, string> = {};
  for (const name of releaseProcess.portEnv) {
    const issued = resolveIssuedPortForProcess(
      project,
      processName,
      name,
      input.issuedPorts,
    );
    if (issued !== undefined) processPorts[name] = issued;
  }
  return {
    ...Object.fromEntries(
      Object.entries(getReleaseProcessEnvironment(project, input)).filter(([name]) =>
        names.has(name),
      ),
    ),
    ...resolveStatePaths(input.stateRoot, releaseProcess.statePathsEnv),
    ...processPorts,
    ...releaseProcess.environment,
    ...Object.fromEntries(
      wireBindings.map(({ service, socketPath }) => [
        service.socketEnvironment,
        socketPath,
      ]),
    ),
  };
}

export function assertReleaseProcessBindingEnvironment(
  project: ReleaseEnvironmentProject,
  processName: string,
  input: ReleaseBinding,
  environment: Readonly<Record<string, string>>,
): Record<string, string> {
  const releaseProcess = project.processes.find(
    (candidate) => candidate.name === processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${processName}`);
  const allowed = bindingEnvironmentNames(project, releaseProcess, input);
  for (const { service, socketPath } of processWireServiceBindings(
    project,
    releaseProcess,
    input,
  )) {
    if (environment[service.socketEnvironment] !== socketPath)
      throw new Error(
        `Wire service socket environment differs: ${service.socketEnvironment}`,
      );
  }
  for (const name of Object.keys(environment)) {
    if (!allowed.has(name)) {
      throw new Error(`Release binding environment name is not declared: ${name}`);
    }
  }
  if (environment[RELEASE_SHA_ENV] !== input.sha) {
    throw new Error('Release binding environment SHA differs from its binding');
  }
  if (environment[RELEASE_ROOT_ENV] !== input.releaseRoot) {
    throw new Error('Release binding environment root differs from its binding');
  }
  if (environment[RELEASE_STATE_ROOT_ENV] !== input.stateRoot) {
    throw new Error('Release binding state root differs from the runtime state root');
  }
  for (const [name, value] of Object.entries(releaseProcess.environment ?? {})) {
    if (environment[name] !== value)
      throw new Error(`Declared process environment differs: ${name}`);
  }
  for (const name of releaseProcess.stateRootEnv) {
    if (environment[name] !== input.stateRoot) {
      throw new Error(`Declared process state environment differs: ${name}`);
    }
  }
  for (const name of Object.keys(releaseProcess.statePathsEnv)) {
    const value = environment[name];
    if (!value || !path.isAbsolute(value))
      throw new Error(`State path binding must be absolute: ${name}`);
  }
  /*
   * The check that makes a reservation authoritative rather than decorative.
   * Without it the node could file ownership of one port and hand the process
   * another, and every observable signal would still say the release succeeded:
   * the variable was supplied, the process started, and the probe answered
   * whatever was actually listening.
   */
  for (const name of releaseProcess.portEnv) {
    const issued = resolveIssuedPortForProcess(
      project,
      processName,
      name,
      input.issuedPorts,
    );
    if (issued === undefined) continue;
    if (environment[name] !== issued) {
      throw new Error(
        `Declared process port environment differs from the port this node issued: ${name} is ${environment[name] ?? 'absent'}, the reservation is ${issued}`,
      );
    }
  }
  /* The same check the port gets, for the same reason: a filed binding the
   * process never received is a registry telling one story and a process
   * another, with every signal reporting success. */
  for (const name of project.environmentNames?.database ?? []) {
    const issued = input.issuedDatabase?.[name];
    if (issued === undefined) continue;
    if (environment[name] !== issued) {
      throw new Error(
        `Declared database environment differs from the one this node issued: ${name}`,
      );
    }
  }
  const identityFile = environment[RELEASE_IDENTITY_FILE_ENV];
  if (project.managedApplicationRuntime && !identityFile) {
    throw new Error('Managed application runtime identity environment is missing');
  }
  if (identityFile) {
    const identityDirectory = path.join(input.releaseRoot, '.release');
    if (
      !path.isAbsolute(identityFile) ||
      path.dirname(identityFile) !== identityDirectory ||
      !/^[a-z0-9][a-z0-9.-]*\.json$/.test(path.basename(identityFile))
    ) {
      throw new Error(
        'Release identity file must be one bounded JSON artifact inside the immutable release',
      );
    }
  }
  const gateHandoffDir = environment[RELEASE_GATE_HANDOFF_DIR_ENV];
  if (gateHandoffDir !== undefined) {
    const expectedHandoffDir = candidateGateHandoffDirectoryFor(
      path.dirname(input.stateRoot),
      input.sha,
    );
    if (
      !path.isAbsolute(gateHandoffDir) ||
      path.resolve(gateHandoffDir) !== expectedHandoffDir
    ) {
      throw new Error(
        'Release gate handoff directory must be the revision-bound candidate handoff directory',
      );
    }
  }
  return Object.fromEntries(
    Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function captureReleaseProcessBindingEnvironment(
  project: ReleaseEnvironmentProject,
  processName: string,
  input: ReleaseBinding,
  observed: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const releaseProcess = project.processes.find(
    (candidate) => candidate.name === processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${processName}`);
  const names = bindingEnvironmentNames(project, releaseProcess, input);
  const captured = Object.fromEntries(
    [...names].flatMap((name) => {
      const value = observed[name];
      return typeof value === 'string' ? [[name, value]] : [];
    }),
  );
  return assertReleaseProcessBindingEnvironment(project, processName, input, captured);
}

export function resolveReleaseCommand(root: string, command: ReleaseCommand) {
  return {
    command: command.executable,
    args: command.args,
    cwd: command.cwd ? path.join(root, command.cwd) : root,
    ...(command.buildResourceClass
      ? { buildResourceClass: command.buildResourceClass }
      : {}),
    ...(command.buildResourceLimits
      ? { buildResourceLimits: command.buildResourceLimits }
      : {}),
  };
}
