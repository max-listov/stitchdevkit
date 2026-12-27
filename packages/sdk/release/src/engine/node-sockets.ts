import { lstat } from 'node:fs/promises';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  describeMissingNodeSockets,
  type NodeSocketCapability,
  type NodeSocketGrants,
} from '../contract/node-sockets.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';

/** Every node socket capability this project's managed bindings ask for. */
function declaredNodeSocketCapabilities(project: ReleaseProject): NodeSocketCapability[] {
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return [];
  return [
    ...new Set(
      Object.values(bindings.processes).flatMap((binding) => [
        ...(binding.boot?.nodeSockets ?? []),
      ]),
    ),
  ].sort();
}

/**
 * What this node will let the declared capabilities reach, checked before the
 * release touches anything.
 *
 * Three ways to be wrong, and all three are named here rather than left to the
 * sandbox: this machine declares no node profile, the profile offers no socket
 * for the capability, or it names one that is not there. The last matters most,
 * because inside `ProtectSystem=strict` a blocked `connect()` is indistinguishable
 * from an application that cannot talk to the socket — the failure arrives
 * hours later, in the wrong repository, as somebody else's bug.
 *
 * A project that declares no capability reads no profile and gets nothing, so a
 * release on a machine that is not a node is unaffected.
 */
async function resolveNodeAccess(input: {
  project: ReleaseProject;
  profileFile?: string | undefined;
}): Promise<NodeSocketGrants | undefined> {
  const declared = declaredNodeSocketCapabilities(input.project);
  if (declared.length === 0) return undefined;
  const profile = await readHostAppsProfile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  ).catch((cause: unknown) => {
    throw new Error(
      `node-socket-profile-unavailable: ${declared.join(', ')} declared, but ${
        isMissing(cause)
          ? 'this machine has no node profile'
          : 'its node profile cannot be read'
      } to resolve them against.`,
      { cause },
    );
  });
  const missing = declared.filter((capability) => !profile.sockets?.[capability]);
  if (missing.length > 0) {
    throw new Error(
      describeMissingNodeSockets(missing, Object.keys(profile.sockets ?? {}).sort()),
    );
  }
  const absent: string[] = [];
  const grants: Record<string, string> = {};
  for (const capability of declared) {
    const target = profile.sockets?.[capability];
    if (!target) continue;
    const status = await orNullWhenAbsent(() => lstat(target));
    if (!status?.isSocket()) {
      absent.push(`${capability} (${target})`);
      continue;
    }
    grants[capability] = target;
  }
  if (absent.length > 0) {
    throw new Error(
      `node-socket-absent: ${absent.join(', ')}. The node declares this socket and it is not there, so the grant would be a writable path to nothing.`,
    );
  }
  return grants;
}

/**
 * The project every unit renderer should be handed, with the node's answer on
 * it.
 *
 * The grant used to travel beside the project as an optional argument through
 * eight call sites, and two of them dropped it — the unit rendered inside the
 * activate stage and the manifest published after verification. Dropping it was
 * indistinguishable from a node that offers nothing, so a correctly declared
 * capability on a correctly configured node refused every release of that
 * application and the evidence pointed at the node profile. Resolution belongs
 * on the project because the project is what every renderer already holds.
 *
 * Idempotent: a project that already carries the node's answer is returned
 * unchanged rather than re-reading the profile, so a release may pass its own
 * resolved project into a nested verification without asking the node twice.
 */
export async function withResolvedNodeSocketGrants<Project extends ReleaseProject>(
  project: Project,
  profileFile?: string | undefined,
): Promise<Project> {
  if (project.nodeSocketGrants) return project;
  const grants = await resolveNodeAccess({
    project,
    ...(profileFile ? { profileFile } : {}),
  });
  return grants ? { ...project, nodeSocketGrants: grants } : project;
}
