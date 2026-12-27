import { lstat } from 'node:fs/promises';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  describeMissingNodeDirectories,
  type NodeDirectoryCapability,
  type NodeDirectoryGrants,
  NodeDirectoryRefusal,
} from '../contract/node-directories.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';

/** Every node directory capability this project's managed bindings ask for. */
export function declaredNodeDirectoryCapabilities(
  project: Pick<ReleaseProject, 'processSupervisor'>,
): NodeDirectoryCapability[] {
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return [];
  return [
    ...new Set(
      Object.values(bindings.processes).flatMap((binding) => [
        ...(binding.boot?.nodeDirectories ?? []),
      ]),
    ),
  ].sort();
}

/**
 * What this node lets the declared directory capabilities write, checked before
 * the release touches anything: no node profile, no path for a capability, or a
 * path that is not a directory are each refused by name rather than left to a
 * read-only mount the application meets at runtime.
 */
export async function resolveNodeDirectoryGrants(input: {
  project: ReleaseProject;
  profileFile?: string | undefined;
}): Promise<NodeDirectoryGrants | undefined> {
  const declared = declaredNodeDirectoryCapabilities(input.project);
  if (declared.length === 0) return undefined;
  return grantNodeDirectories(declared, input.profileFile);
}

/**
 * What this node's profile grants each capability, every one of them a directory that is there. The
 * release asks it before it changes anything, and `apps deployment-directories` answers it to a check
 * on another machine, so the two read one node the same way.
 */
export async function grantNodeDirectories(
  declared: readonly NodeDirectoryCapability[],
  profileFile?: string | undefined,
): Promise<NodeDirectoryGrants> {
  const profile = await readHostAppsProfile(profileFile ? { profileFile } : {}).catch(
    (cause: unknown) => {
      throw new NodeDirectoryRefusal(
        'node-directory-profile-unavailable',
        `node-directory-profile-unavailable: ${declared.join(', ')} declared, but ${
          isMissing(cause)
            ? 'this machine has no node profile'
            : 'its node profile cannot be read'
        } to resolve them against.`,
        { cause },
      );
    },
  );
  const missing = declared.filter((capability) => !profile.directories?.[capability]);
  if (missing.length > 0) {
    throw new NodeDirectoryRefusal(
      'node-directory-capability-unavailable',
      describeMissingNodeDirectories(
        missing,
        Object.keys(profile.directories ?? {}).sort(),
      ),
    );
  }
  const absent: string[] = [];
  const grants: Record<string, string> = {};
  for (const capability of declared) {
    const target = profile.directories?.[capability];
    if (!target) continue;
    const status = await orNullWhenAbsent(() => lstat(target));
    if (!status?.isDirectory()) {
      absent.push(`${capability} (${target})`);
      continue;
    }
    grants[capability] = target;
  }
  if (absent.length > 0) {
    throw new NodeDirectoryRefusal(
      'node-directory-absent',
      `node-directory-absent: ${absent.join(', ')}. The node declares this directory and it is not there.`,
    );
  }
  return grants;
}

/** The project with the node's directory answer on it; idempotent like socket grants. */
export async function withResolvedNodeDirectoryGrants<Project extends ReleaseProject>(
  project: Project,
  profileFile?: string | undefined,
): Promise<Project> {
  if (project.nodeDirectoryGrants) return project;
  const grants = await resolveNodeDirectoryGrants({
    project,
    ...(profileFile ? { profileFile } : {}),
  });
  return grants ? { ...project, nodeDirectoryGrants: grants } : project;
}
