import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';
import { TRAFFIC_SWITCH_ADDRESS_ENV } from '../traffic-switch/node-layout.ts';
import { barePortEnvironmentName } from './port-variable.ts';
import type { RepositoryReleaseProject } from './project.ts';
import { CANONICAL_RELEASE_ENV_NAMES } from './release-environment-prefix.ts';

/**
 * The names the engine writes into a process's environment itself, on every deployment, whatever
 * the project declares: the activation context, the four `DEVKIT_RELEASE_*` names and the address
 * of the node's traffic switch.
 *
 * A private file may not set one. systemd lets `EnvironmentFile=` override `Environment=`, and a
 * scheduled role's unit and the traffic switch's address reach the process only as `Environment=`,
 * so a value in the file would beat the engine's at one start and lose to it at another.
 */
export const ENGINE_RESERVED_ENVIRONMENT_NAMES: readonly string[] = [
  APPLICATION_ACTIVATION_CONTEXT_ENV,
  ...CANONICAL_RELEASE_ENV_NAMES.all,
  TRAFFIC_SWITCH_ADDRESS_ENV,
];

/** The names of `names` the engine reserves for itself. */
export function engineReservedEnvironmentNames(names: Iterable<string>): string[] {
  const reserved = new Set(ENGINE_RESERVED_ENVIRONMENT_NAMES);
  return [...names].filter((name) => reserved.has(name));
}

/**
 * Every name the deployment supplies to the project's processes itself, so none is ever required
 * of the project's private file: the engine's own names, the ports the node issues, the state
 * roots and paths, the values the release declaration sets on a process, the variables a role of
 * the project declaration listens on (`listenerVariables`, its port and bind address), and the
 * database names when the node issued this deployment a database of its own (`issuedDatabaseNames`,
 * the names only: the values are the node's and are not needed to say which names it fills).
 * A deployment the node issued no database keeps the one its private file points at, so there a
 * database name is the file's like any other.
 *
 * The one list of them: `devkit setup`, `devkit env` and the check of the private file before the
 * switch all ask here, so a name the node fills is never also asked of the person filling the file.
 */
export function deploymentSuppliedEnvironmentNames(
  project: Pick<RepositoryReleaseProject, 'processes' | 'environmentNames'>,
  input: {
    readonly listenerVariables?: readonly string[];
    readonly issuedDatabaseNames?: readonly string[];
  } = {},
): ReadonlySet<string> {
  const issuedDatabase = new Set(input.issuedDatabaseNames ?? []);
  return new Set<string>([
    ...ENGINE_RESERVED_ENVIRONMENT_NAMES,
    ...(project.environmentNames?.ports ?? []).map(barePortEnvironmentName),
    ...(project.environmentNames?.database ?? []).filter((name) =>
      issuedDatabase.has(name),
    ),
    ...project.processes.flatMap((process) => [
      ...process.portEnv,
      ...process.stateRootEnv,
      ...Object.keys(process.statePathsEnv),
      ...Object.keys(process.environment ?? {}),
    ]),
    ...(input.listenerVariables ?? []),
  ]);
}
