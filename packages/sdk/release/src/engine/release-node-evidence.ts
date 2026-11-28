import { readNodeIdentity } from '../host-apps/node-identity.ts';
import { readInstalledNodeSurfaceOutcome } from '../node/update/surface.ts';

/**
 * Which node a release happened on, and on which surface.
 *
 * Both facts already existed on disk and neither reached the document written
 * to answer questions afterwards. Everything here degrades to `null` rather
 * than to a guess: an identity that is not installed and a surface that cannot
 * be read are both *unknown*, and recording this build's own surface in place
 * of an unreadable one would turn a gap into a false answer.
 */
export async function releaseNodeEvidence(stateRoot: string): Promise<{
  nodeId: string | null;
  surface: { major: number; minor: number; minimumMajor: number } | null;
}> {
  // tolerates: an identity that cannot be read; it is recorded as unknown (null), never as this build's own.
  const identity = await readNodeIdentity(stateRoot).catch(() => null);
  // tolerates: a surface that cannot be read; it is recorded as unknown (null), never as this build's own.
  const surface = await readInstalledNodeSurfaceOutcome(stateRoot).catch(() => null);
  return {
    nodeId: identity?.status === 'installed' ? identity.identity.nodeId : null,
    surface:
      surface?.status === 'installed'
        ? {
            major: surface.surface.major,
            minor: surface.surface.minor,
            minimumMajor: surface.surface.minimumMajor,
          }
        : null,
  };
}
