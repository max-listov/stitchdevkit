import type { ReleaseProject } from '../../src/contract/project.ts';
import { withResolvedNodeSocketGrants } from '../../src/engine/node-sockets.ts';

/** The sockets this node grants a project, or none when the project declares nothing. */
export async function resolveNodeSocketGrants(input: {
  project: ReleaseProject;
  profileFile?: string | undefined;
}) {
  return (await withResolvedNodeSocketGrants(input.project, input.profileFile))
    .nodeSocketGrants;
}
