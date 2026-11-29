import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  type InstalledRelease,
  type OriginInstalledRelease,
  verifyInstalledRelease,
} from './installed-release.ts';

/**
 * The release a consumer has installed, verified against the key this machine approved, or
 * against the key the caller names where the machine approved none.
 *
 * The root is resolved first, so a root reached through a link is judged where it really is.
 */
export async function verifyInstalledConsumerRelease(
  consumerRoot: string | undefined,
  publicKeyPem: string,
): Promise<OriginInstalledRelease>;
export async function verifyInstalledConsumerRelease(
  consumerRoot?: string,
  publicKeyPem?: string,
): Promise<InstalledRelease>;
export async function verifyInstalledConsumerRelease(
  consumerRoot = process.cwd(),
  publicKeyPem?: string,
): Promise<InstalledRelease> {
  const root = await realpath(path.resolve(consumerRoot));
  if (publicKeyPem !== undefined) {
    return await verifyInstalledRelease({ root, publicKeyPem });
  }
  return await verifyInstalledRelease({ root });
}
