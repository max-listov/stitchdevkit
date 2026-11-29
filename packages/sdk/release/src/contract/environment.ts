import path from 'node:path';
import { RELEASE_STATE_ROOT_ENV } from '../../../src/application-state-root.ts';
import { wireServiceSocketPath } from '../node/service/wire-service-socket.ts';
import type { ReleaseCommand } from './command-schema.ts';
import type { ReleaseProject } from './project.ts';
import {
  CANONICAL_RELEASE_ENV_NAMES,
  type ReleaseEnvironmentNames,
  resolveReleaseEnvironmentNames,
} from './release-environment-prefix.ts';
import { resolveProcessWireServices } from './wire-kit.ts';

export const RELEASE_SHA_ENV = CANONICAL_RELEASE_ENV_NAMES.sha;
export const RELEASE_ROOT_ENV = CANONICAL_RELEASE_ENV_NAMES.root;
export const RELEASE_IDENTITY_FILE_ENV = CANONICAL_RELEASE_ENV_NAMES.identityFile;
export const MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH =
  '.release/managed-application-runtime-passport.json';

const RELEASE_BINDING_ENVIRONMENT_NAMES: readonly string[] = [
  RELEASE_SHA_ENV,
  RELEASE_ROOT_ENV,
  RELEASE_STATE_ROOT_ENV,
  RELEASE_IDENTITY_FILE_ENV,
];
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

export function getReleaseEnvironment(
  project: ReleaseProject,
  input: ReleaseBinding,
): Record<string, string> {
  const environment: Record<string, string> = {
    [RELEASE_SHA_ENV]: input.sha,
    [RELEASE_ROOT_ENV]: input.releaseRoot,
    [RELEASE_STATE_ROOT_ENV]: input.stateRoot,
  };
  for (const name of project.environmentNames?.database ?? []) {
    const issued = input.issuedDatabase?.[name];
    if (issued !== undefined) environment[name] = issued;
  }
  for (const process of project.processes) {
    for (const name of process.stateRootEnv) environment[name] = input.stateRoot;
    for (const [name, value] of Object.entries(process.statePathsEnv)) {
      if (
        RELEASE_BINDING_ENVIRONMENT_NAME_SET.has(name) ||
        project.processes.some(
          (entry) => entry.stateRootEnv.includes(name) || entry.portEnv.includes(name),
        ) ||
        (project.environmentNames?.database ?? []).includes(name)
      ) {
        throw new Error(
          `State path environment collides with a reserved binding: ${name}`,
        );
      }
      if (environment[name] !== undefined && environment[name] !== value)
        throw new Error(`Conflicting state path binding: ${name}`);
      environment[name] = value;
    }
    /*
     * A name the node issued nothing for keeps whatever the deployment already
     * arranges for it. That is the same rule the runtime root follows: a project
     * that brought its own placement keeps it, and the registry records
     * ownership rather than moving a live deployment.
     */
    for (const name of process.portEnv) {
      const issued = input.issuedPorts?.[name];
      if (issued !== undefined) environment[name] = issued;
    }
  }
  return environment;
}

export function getReleaseProcessEnvironment(
  project: ReleaseProject,
  input: ReleaseBinding,
): Record<string, string> {
  const environment = getReleaseEnvironment(project, input);
  if (project.managedApplicationRuntime) {
    environment[RELEASE_IDENTITY_FILE_ENV] = path.join(
      input.releaseRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
  }
  return environment;
}

/** The services a process serves, with each kit resolved from the release it runs. */
function processWireServices(
  releaseProcess: ReleaseProject['processes'][number],
  input: ReleaseBinding,
  allowPriorManifestKey = false,
) {
  return resolveProcessWireServices(
    { releaseRoot: input.releaseRoot, allowPriorManifestKey },
    releaseProcess,
  );
}

/** Every name a process binding may carry: the engine's own, the process's declared ones and the project's issued ones. */
function bindingEnvironmentNames(
  project: ReleaseProject,
  releaseProcess: ReleaseProject['processes'][number],
  input: ReleaseBinding,
  names: ReleaseEnvironmentNames = CANONICAL_RELEASE_ENV_NAMES,
): Set<string> {
  return new Set<string>([
    ...names.all,
    ...releaseProcess.stateRootEnv,
    ...Object.keys(releaseProcess.statePathsEnv),
    ...releaseProcess.portEnv,
    ...Object.keys(releaseProcess.environment ?? {}),
    ...processWireServices(releaseProcess, input, !names.canonical).map(
      (service) => service.socketEnvironment,
    ),
    ...(project.environmentNames?.database ?? []),
  ]);
}

export function getReleaseProcessBindingEnvironment(
  project: ReleaseProject,
  processName: string,
  input: ReleaseBinding,
): Record<string, string> {
  const releaseProcess = project.processes.find(
    (candidate) => candidate.name === processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${processName}`);
  const names = bindingEnvironmentNames(project, releaseProcess, input);
  return {
    ...Object.fromEntries(
      Object.entries(getReleaseProcessEnvironment(project, input)).filter(([name]) =>
        names.has(name),
      ),
    ),
    ...releaseProcess.environment,
    ...Object.fromEntries(
      processWireServices(releaseProcess, input).map((service) => [
        service.socketEnvironment,
        wireServiceSocketPath({ ...input, process: processName, service }),
      ]),
    ),
  };
}

export function assertReleaseProcessBindingEnvironment(
  project: ReleaseProject,
  processName: string,
  input: ReleaseBinding,
  environment: Readonly<Record<string, string>>,
  options?: { allowPriorReleasePrefix?: boolean },
): Record<string, string> {
  const releaseProcess = project.processes.find(
    (candidate) => candidate.name === processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${processName}`);
  const names = resolveReleaseEnvironmentNames(
    environment,
    options?.allowPriorReleasePrefix === true,
  );
  const allowed = bindingEnvironmentNames(project, releaseProcess, input, names);
  for (const service of processWireServices(releaseProcess, input, !names.canonical)) {
    if (
      environment[service.socketEnvironment] !==
      wireServiceSocketPath({ ...input, process: processName, service })
    )
      throw new Error(
        `Wire service socket environment differs: ${service.socketEnvironment}`,
      );
  }
  for (const name of Object.keys(environment)) {
    if (!allowed.has(name)) {
      throw new Error(`Release binding environment name is not declared: ${name}`);
    }
  }
  if (environment[names.sha] !== input.sha) {
    throw new Error('Release binding environment SHA differs from its binding');
  }
  if (environment[names.root] !== input.releaseRoot) {
    throw new Error('Release binding environment root differs from its binding');
  }
  if (environment[names.stateRoot] !== input.stateRoot) {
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
    const issued = input.issuedPorts?.[name];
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
  const identityFile = environment[names.identityFile];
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
  return Object.fromEntries(
    Object.entries(environment).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function captureReleaseProcessBindingEnvironment(
  project: ReleaseProject,
  processName: string,
  input: ReleaseBinding,
  observed: Readonly<Record<string, unknown>>,
  options?: { allowPriorReleasePrefix?: boolean },
): Record<string, string> {
  const releaseProcess = project.processes.find(
    (candidate) => candidate.name === processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${processName}`);
  const envNames = resolveReleaseEnvironmentNames(
    observed,
    options?.allowPriorReleasePrefix === true,
  );
  const names = bindingEnvironmentNames(project, releaseProcess, input, envNames);
  const captured = Object.fromEntries(
    [...names].flatMap((name) => {
      const value = observed[name];
      return typeof value === 'string' ? [[name, value]] : [];
    }),
  );
  return assertReleaseProcessBindingEnvironment(
    project,
    processName,
    input,
    captured,
    options,
  );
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
