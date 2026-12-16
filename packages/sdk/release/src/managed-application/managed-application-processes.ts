import type { SingleInstanceDeclaration } from '../contract/single-instance.ts';
import type { ResolvedApplicationRole } from './application-role.ts';
import type { ManagedApplicationReleaseDeclaration } from './managed-application-release-schema.ts';

/** The release processes of an application's continuous roles, with their logs, state and ports. */
export function buildManagedProcesses(
  application: ManagedApplicationReleaseDeclaration,
  roles: readonly ResolvedApplicationRole[],
  logRootOf: (role: ResolvedApplicationRole) => string,
) {
  /* A scheduled role is no process: its timer and `oneshot` unit come from its schedule binding. */
  return roles
    .filter((role) => role.schedule === undefined)
    .map((role) => {
      const mergedStatePathsEnv = {
        ...(application.statePathsEnv ?? {}),
        ...(role.statePathsEnv ?? {}),
      };
      const customLogs = application.roles.length === 0 ? application.logs : role.logs;
      const singleInstance: SingleInstanceDeclaration | undefined =
        role.singleInstance === undefined
          ? undefined
          : role.singleInstance === true
            ? true
            : { ...role.singleInstance };
      return {
        name: role.processName,
        cwd: role.cwd ?? role.packageRoot ?? application.packageRoot,
        executable: role.entrypoint,
        outputs: role.outputs ?? application.outputs,
        runtimeStatePaths:
          application.roles.length === 0
            ? [...(application.runtimeStatePaths ?? [])]
            : [...(role.runtimeStatePaths ?? [])],
        ...(role.previousBuildAssets?.length
          ? { previousBuildAssets: [...role.previousBuildAssets] }
          : {}),
        ...(role.dependsOnProcessNames?.length
          ? { dependsOn: [...role.dependsOnProcessNames] }
          : {}),
        stateRootEnv: application.stateRootEnvironment,
        ...(Object.keys(mergedStatePathsEnv).length > 0
          ? { statePathsEnv: mergedStatePathsEnv }
          : {}),
        portEnv: role.portEnvironmentName ? [role.portEnvironmentName] : [],
        ...(role.environment && Object.keys(role.environment).length > 0
          ? { environment: { ...role.environment } }
          : {}),
        ...(role.exclusive ? { exclusiveResource: role.exclusive.resource } : {}),
        ...(singleInstance !== undefined ? { singleInstance } : {}),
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
