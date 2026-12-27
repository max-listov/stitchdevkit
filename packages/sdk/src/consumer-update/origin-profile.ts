import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { machineFolders } from '../devkit-folders.ts';
import { isMissing, presenceOf } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import { nodeTargetRoot, underNodeRoot } from '../node-target-root.ts';

/**
 * Where a machine says which signed origin its consumers update from.
 *
 * Without this the no-argument updater had exactly one default left — the
 * public mirror — and a mirror that stopped receiving releases is
 * indistinguishable from a mirror that is current. A consumer on 0.18.2 was
 * offered 0.17.16 and told it was an ordinary transaction.
 *
 * The profile is machine state, not consumer state: it names an origin root and
 * a trusted public key, never a version, a tag or a project. Installing it is
 * how an operator says "this machine belongs to that origin"; its absence is a
 * named outcome, not a silent fallback.
 */
export const ConsumerOriginProfileSchema = z.strictObject({
  schema: z.literal('consumer-origin-profile/v1'),
  originRoot: z.string().startsWith('/'),
  publicKeyPath: z.string().startsWith('/'),
});
export type ConsumerOriginProfile = z.infer<typeof ConsumerOriginProfileSchema>;

export type ConsumerOriginProfileOutcome =
  | { status: 'installed'; profile: ConsumerOriginProfile; publicKeyPem: string }
  | { status: 'missing'; profilePath: string }
  | { status: 'corrupt'; profilePath: string; detail: string; cause?: unknown };

/**
 * The fixed location, chosen by platform. `targetRoot` exists so a test can own
 * a whole filesystem prefix; no caller may select the file itself, because a
 * caller-selected trust root is not a trust root.
 */
export function consumerOriginProfilePath(
  input: { platform?: NodeJS.Platform; homeDirectory?: string; targetRoot?: string } = {},
): string {
  const platform = input.platform ?? process.platform;
  const targetRoot = nodeTargetRoot({ targetRoot: input.targetRoot });
  const rooted = (absolute: string): string => underNodeRoot(targetRoot, absolute);
  if (platform === 'darwin') {
    const home = path.resolve(input.homeDirectory ?? homedir());
    // program-folder: the file an owner put there by hand; every version on the Mac reads it.
    return rooted(
      path.join(home, 'Library/Application Support/StitchDevKit/origin-profile.json'),
    );
  }
  return rooted(path.join(machineFolders().config, 'origin-profile.json'));
}

export async function readConsumerOriginProfile(
  input: { platform?: NodeJS.Platform; homeDirectory?: string; targetRoot?: string } = {},
): Promise<ConsumerOriginProfileOutcome> {
  const profilePath = consumerOriginProfilePath(input);
  const raw = await readFile(profilePath, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return { status: 'missing', profilePath };
  const parsed = ConsumerOriginProfileSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    return { status: 'corrupt', profilePath, detail: 'profile content is not valid' };
  }
  /*
   * A profile naming a key nobody can read is corrupt rather than missing: the
   * operator meant to bind this machine, and falling back to the mirror would
   * quietly undo that intent.
   */
  const keyRead = await presenceOf(() => readFile(parsed.data.publicKeyPath, 'utf8'));
  if (keyRead.status === 'absent') {
    return {
      status: 'corrupt',
      profilePath,
      detail: `trusted public key is missing: ${parsed.data.publicKeyPath}`,
    };
  }
  if (keyRead.status === 'unavailable') {
    return {
      status: 'corrupt',
      profilePath,
      detail: `trusted public key is unreadable: ${parsed.data.publicKeyPath}`,
      cause: keyRead.cause,
    };
  }
  return { status: 'installed', profile: parsed.data, publicKeyPem: keyRead.value };
}
