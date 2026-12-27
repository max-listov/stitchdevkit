import path from 'node:path';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import { identityKey } from './release-identity.ts';
import { readState, withObservationIndexLock, writeState } from './release-state.ts';

export async function registerNodeReleaseObservationSource(input: {
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
  stateRoot: string;
  now?: () => Date;
}): Promise<'registered' | 'already-registered' | 'conflict'> {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const runtimeRoot = path.resolve(input.runtimeRoot);
  const stateRoot = path.resolve(input.stateRoot);
  return await withObservationIndexLock(stateRoot, async () => {
    const { state } = await readState(stateRoot);
    const key = identityKey(identity);
    const existing = state.checkpoints[key];
    if (existing && existing.runtimeRoot !== runtimeRoot) return 'conflict';
    if (existing?.accepted) return 'already-registered';
    state.checkpoints[key] = existing
      ? { ...existing, accepted: true }
      : { identity, runtimeRoot, ownerCursor: null, active: true, accepted: true };
    await writeState(stateRoot, state);
    return 'registered';
  });
}
