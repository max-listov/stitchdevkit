import {
  type NodeCapabilityRecord,
  readNodeCapabilityOutcome,
} from '../../src/host-apps/node-identity.ts';

/** The capabilities a node installed, or none when its record is absent or corrupt. */
export async function readNodeCapabilities(
  stateRoot: string,
): Promise<NodeCapabilityRecord | null> {
  const outcome = await readNodeCapabilityOutcome(stateRoot);
  return outcome.status === 'installed' ? outcome.record : null;
}
