import type { SystemdManagedBootBinding } from '../contract/adapters.ts';
import {
  describeMissingNodeDirectories,
  describeUnresolvedNodeDirectories,
  resolveNodeDirectoryPaths,
} from '../contract/node-directories.ts';
import {
  describeMissingNodeSockets,
  describeUnresolvedNodeSockets,
  resolveNodeSocketPaths,
} from '../contract/node-sockets.ts';
import type { ReleaseProject } from '../contract/project.ts';

/** The node's exact answer to this process, never grants requested by another process. */
export function systemdNodeAccess(
  project: ReleaseProject,
  boot: Pick<SystemdManagedBootBinding, 'nodeSockets' | 'nodeDirectories'>,
) {
  const sockets = resolveNodeSocketPaths({
    declared: boot.nodeSockets ?? [],
    grants: project.nodeSocketGrants,
  });
  if (sockets.status === 'missing')
    throw new Error(describeMissingNodeSockets(sockets.missing, sockets.offered));
  if (sockets.status === 'unresolved')
    throw new Error(describeUnresolvedNodeSockets(sockets.declared));
  const directories = resolveNodeDirectoryPaths({
    declared: boot.nodeDirectories ?? [],
    grants: project.nodeDirectoryGrants,
  });
  if (directories.status === 'missing')
    throw new Error(
      describeMissingNodeDirectories(directories.missing, directories.offered),
    );
  if (directories.status === 'unresolved')
    throw new Error(describeUnresolvedNodeDirectories(directories.declared));
  return {
    sockets: sockets.paths,
    directories: directories.paths,
  };
}
