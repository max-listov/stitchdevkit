import { z } from 'zod';
import { readBoundedRegularFile } from './bounded-file.ts';
import { readConsumerOriginProfile } from './consumer-update/origin-profile.ts';
import { isMissing } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import type { ReleaseOriginManifest } from './release-origin-contract.ts';
import { verifyReleaseOriginManifestIdentity } from './release-origin-record.ts';
import { originReleaseManifestPath } from './release-origin-storage.ts';

/** Where releases come from on a machine, and the key it approved to trust them by. */
export interface ReleaseBinding {
  originRoot: string;
  publicKeyPem: string;
}

/** The machine's own binding, or the sentence that says why there is none. */
export async function resolveReleaseBinding(
  explicit: Partial<ReleaseBinding> = {},
  profileInput: Parameters<typeof readConsumerOriginProfile>[0] = {},
): Promise<ReleaseBinding> {
  if (explicit.originRoot !== undefined && explicit.publicKeyPem !== undefined)
    return { originRoot: explicit.originRoot, publicKeyPem: explicit.publicKeyPem };
  const profile = await readConsumerOriginProfile(profileInput);
  if (profile.status !== 'installed') {
    throw new Error(
      profile.status === 'missing'
        ? `origin-key-unavailable: this machine has no approved release key (${profile.profilePath} is missing)`
        : `origin-key-unavailable: this machine's release key cannot be used (${profile.detail})`,
    );
  }
  return {
    originRoot: explicit.originRoot ?? profile.profile.originRoot,
    publicKeyPem: explicit.publicKeyPem ?? profile.publicKeyPem,
  };
}

/**
 * Whether the machine has an origin to read releases from. Only a machine with no profile at all
 * has none: a profile that is there and cannot be used is a fault to report, not an absence.
 */
export async function machineHasOrigin(
  explicit: Partial<ReleaseBinding> = {},
  profileInput: Parameters<typeof readConsumerOriginProfile>[0] = {},
): Promise<boolean> {
  if (explicit.originRoot !== undefined && explicit.publicKeyPem !== undefined)
    return true;
  return (await readConsumerOriginProfile(profileInput)).status !== 'missing';
}

/**
 * The signed record of one release exactly as the origin wrote it, verified against the key the
 * machine approved.
 *
 * The raw object is returned beside the parsed one because the digest and the signature cover every
 * field as written; a receipt that stores the parsed object would drop what a later producer adds
 * and stop verifying.
 */
export async function readSignedReleaseRecord(input: {
  version: string;
  binding: ReleaseBinding;
}): Promise<{ raw: Record<string, unknown>; manifest: ReleaseOriginManifest }> {
  const file = originReleaseManifestPath(input.binding.originRoot, input.version);
  const text = await readBoundedRegularFile(file, 1_048_576).catch((error: unknown) => {
    if (isMissing(error)) {
      throw new Error(
        `release-record-unavailable: the origin of this machine holds no record of ${input.version}`,
      );
    }
    throw error;
  });
  const raw = z.record(z.string(), z.unknown()).parse(parseJsonOrNull(text));
  const verified = verifyReleaseOriginManifestIdentity({
    raw,
    publicKeyPem: input.binding.publicKeyPem,
    requestedVersion: input.version,
  });
  if ('status' in verified) {
    throw new Error(
      `release-record-refused: the record of ${input.version} is ${verified.status}`,
    );
  }
  return { raw, manifest: verified };
}
