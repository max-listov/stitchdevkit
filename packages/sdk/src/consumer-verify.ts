import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { type InstalledRelease, verifyInstalledRelease } from './installed-release.ts';

/**
 * The release a consumer has installed, verified against the key this machine approved, or
 * against the key the caller names where the machine approved none.
 *
 * The root is resolved first, so a root reached through a link is judged where it really is.
 */
export async function verifyInstalledConsumerRelease(
  consumerRoot = process.cwd(),
  publicKeyPem?: string,
): Promise<InstalledRelease> {
  return await verifyInstalledRelease({
    root: await realpath(path.resolve(consumerRoot)),
    ...(publicKeyPem === undefined ? {} : { publicKeyPem }),
  });
}
