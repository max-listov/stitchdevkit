import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { canonicalDigest } from 'stitchdevkit';
import { writeFileAtomic } from 'stitchkit/files';
import {
  type HostAppsProfile,
  HostAppsProfileSchema,
} from '../../packages/sdk/release/src/host-apps/profile.ts';
import { declareInternalReleaseJob } from '../../packages/sdk/release/src/node/job/internal-release-job.ts';
import type { ReleaseOwnerProfile } from './contract.ts';
import { readRootOwnedFile } from './io.ts';
import { readOwnerProfile } from './owner-profile.ts';

const COMMAND = '/usr/local/bin/stitchdevkit-release-operator';
const PROFILE = '/etc/stitchdevkit/apps-profile.json';
export const INTERNAL_RELEASE_JOB_NAME = 'publish-internal-release';

export function withInternalReleaseJob(
  profile: HostAppsProfile,
  command: string,
  profileRevision: string,
): HostAppsProfile {
  const current = profile.jobs?.find((job) => job.name === INTERNAL_RELEASE_JOB_NAME);
  if (current && current.command !== command)
    throw new Error('internal-release-job-name-collision');
  const job = declareInternalReleaseJob({
    name: INTERNAL_RELEASE_JOB_NAME,
    command,
    profileRevision,
    limits: { timeoutMs: 3_600_000, reserveMemoryMb: 2_048, resourceClass: 'heavy' },
  });
  return HostAppsProfileSchema.parse({
    ...profile,
    jobs: [...(profile.jobs ?? []).filter((entry) => entry.name !== job.name), job],
  });
}

/** Refresh only this owner's declared job; caller grants remain an independent authority. */
export async function syncInternalReleaseJob(
  input: {
    command?: string;
    profileFile?: string;
    ownerProfile?: () => Promise<ReleaseOwnerProfile>;
  } = {},
): Promise<void> {
  const command = input.command ?? COMMAND;
  const profileFile = input.profileFile ?? PROFILE;
  try {
    await access(command, constants.X_OK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  const profile = HostAppsProfileSchema.parse(
    JSON.parse(await readRootOwnedFile(profileFile, 1_048_576)),
  );
  const next = withInternalReleaseJob(
    profile,
    command,
    canonicalDigest(await (input.ownerProfile ?? readOwnerProfile)()),
  );
  if (canonicalDigest(profile) !== canonicalDigest(next)) {
    await writeFileAtomic(profileFile, `${JSON.stringify(next, null, 2)}\n`, {
      mode: (await stat(profileFile)).mode & 0o777,
    });
  }
}
