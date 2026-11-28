import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { presenceOf } from '../fs-presence.ts';
import {
  type ConsumerOriginProfile,
  ConsumerOriginProfileSchema,
  consumerOriginProfilePath,
} from './origin-profile.ts';

/** Bind this machine to a signed origin after checking that the approved key can be read. */
export async function writeConsumerOriginProfile(input: {
  originRoot: string;
  publicKeyPath: string;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
}): Promise<{ profilePath: string; profile: ConsumerOriginProfile }> {
  const profile = ConsumerOriginProfileSchema.parse({
    schema: 'consumer-origin-profile/v1',
    originRoot: path.resolve(input.originRoot),
    publicKeyPath: path.resolve(input.publicKeyPath),
  });
  const keyRead = await presenceOf(() => readFile(profile.publicKeyPath, 'utf8'));
  if (keyRead.status !== 'ok') {
    throw new Error(
      `Trusted public key is ${keyRead.status === 'absent' ? 'missing' : 'unreadable'}, so this machine is not bound: ${profile.publicKeyPath}`,
      keyRead.status === 'unavailable' ? { cause: keyRead.cause } : undefined,
    );
  }
  const profilePath = consumerOriginProfilePath({
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  });
  await mkdirExactMode(path.dirname(profilePath), { mode: 0o755, recursive: true });
  await writeFileAtomic(profilePath, `${JSON.stringify(profile, null, 2)}\n`, {
    mode: 0o644,
  });
  return { profilePath, profile };
}
