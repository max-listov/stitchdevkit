import path from 'node:path';
import { type ReleaseOwnerProfile, ReleaseOwnerProfileSchema } from './contract.ts';
import { readRootOwnedFile } from './io.ts';

/** The installed owner profile. The installed owner boundary supplies this path, never a transport caller. */
export const OWNER_PROFILE_FILE = '/etc/stitchdevkit/release-owner.json';

export async function readOwnerProfile(
  file = OWNER_PROFILE_FILE,
  expectedUid = 0,
): Promise<ReleaseOwnerProfile> {
  return ReleaseOwnerProfileSchema.parse(
    JSON.parse(await readRootOwnedFile(file, 65_536, expectedUid)),
  );
}

export async function readReleaseOperatorState(
  profile: ReleaseOwnerProfile,
  expectedUid = 0,
): Promise<unknown> {
  try {
    return JSON.parse(
      await readRootOwnedFile(
        path.join(profile.stateRoot, profile.version, 'state.json'),
        undefined,
        expectedUid,
      ),
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}
