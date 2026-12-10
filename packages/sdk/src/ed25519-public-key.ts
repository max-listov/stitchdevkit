import { createPublicKey, type KeyObject } from 'node:crypto';

/** Parse an Ed25519 SPKI public key PEM, throwing when malformed or not an Ed25519 key. */
export function parseEd25519PublicKeyPem(pem: string): KeyObject {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `expected ed25519 public key, got ${key.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  return key;
}
