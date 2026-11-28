import {
  lstatOrNull,
  readReleaseOriginPrivateKeySecure,
  releaseOriginKeyId,
  releaseOriginPublicKey,
} from 'stitchdevkit';
import type { ReleaseOwnerProfile, ReleaseTransactionOutcome } from './contract.ts';
import { readRootOwnedFile } from './io.ts';

/**
 * The trust root is readable and the signing key is where the profile says: the
 * public key to verify against, or the `identity-incomplete` outcome that names
 * the key id the missing private half must match. This precedes workspace
 * creation, so a release without a key stops before its first install.
 */
export async function identityPreflight(
  profile: ReleaseOwnerProfile,
  ownerUid: number,
): Promise<{ publicKeyPem: string } | ReleaseTransactionOutcome> {
  const publicKeyPem = await readRootOwnedFile(profile.publicKeyPath, 16_384, ownerUid);
  const expectedKeyId = releaseOriginKeyId(publicKeyPem);
  const privateMetadata = await lstatOrNull(profile.privateKeyPath);
  if (!privateMetadata?.isFile() || privateMetadata.isSymbolicLink()) {
    return {
      status: 'identity-incomplete',
      expectedKeyId,
      privateKeyPath: profile.privateKeyPath,
    };
  }
  if (
    privateMetadata.uid !== ownerUid ||
    privateMetadata.nlink !== 1 ||
    (privateMetadata.mode & 0o177) !== 0
  ) {
    throw new Error('Origin private key ownership or mode contract failed');
  }
  return { publicKeyPem };
}

/** The private key, read only once the candidate bytes are proven, and only if it is the trusted key's pair. */
export async function loadSigner(
  profile: ReleaseOwnerProfile,
  publicKeyPem: string,
  ownerUid: number,
): Promise<string> {
  const privateKeyPem = await readReleaseOriginPrivateKeySecure({
    file: profile.privateKeyPath,
    expectedUid: ownerUid,
  });
  if (
    releaseOriginKeyId(releaseOriginPublicKey(privateKeyPem)) !==
    releaseOriginKeyId(publicKeyPem)
  ) {
    throw new Error('Origin private key does not match the configured trust root');
  }
  return privateKeyPem;
}
