import { defaultWireSocketPath } from '@stitchwire/client';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { wireAgentSocketOf } from './wire-agent-state.ts';

/** The socket of the wire agent of this machine: the one named, of the environment, of the profile, or the usual. */
export async function resolveWireAgentSocket(explicit?: string): Promise<string> {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const fromEnv = Bun.env.STITCHWIRE_SOCKET?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  try {
    const profileFile = await resolveHostAppsProfileFile({});
    const profile = await readHostAppsProfile({ profileFile });
    const configured = wireAgentSocketOf(profile);
    if (configured !== undefined && configured.length > 0) return configured;
  } catch {
    // tolerates: missing or unreadable node apps profile falls back to StitchWire default socket path.
  }
  return defaultWireSocketPath();
}
