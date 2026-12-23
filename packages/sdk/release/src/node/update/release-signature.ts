import { type KeyObject, verify } from 'node:crypto';

/** One raw Ed25519 signature. */
const ED25519_SIGNATURE_BYTES = 64;

/**
 * The signatures in a `SHA256SUMS.sig`: one of 64 bytes, or two in a row while the release key is
 * being changed. No key is named and the order means nothing. Any other length is refused: a
 * remainder nobody checked would be bytes a release carries unsigned.
 */
export function splitReleaseSignatures(bytes: Uint8Array): readonly Uint8Array[] {
  const count = bytes.byteLength / ED25519_SIGNATURE_BYTES;
  if (count !== 1 && count !== 2)
    throw new Error(
      `release-signature-length-invalid: ${bytes.byteLength} bytes; one signature is ${ED25519_SIGNATURE_BYTES} and two are ${2 * ED25519_SIGNATURE_BYTES}`,
    );
  return Array.from({ length: count }, (_, index) =>
    bytes.subarray(
      index * ED25519_SIGNATURE_BYTES,
      (index + 1) * ED25519_SIGNATURE_BYTES,
    ),
  );
}

/** Whether any signature in `signatureBytes` is `publicKey`'s over exactly `signedBytes`. */
export function isSignedByReleaseKey(input: {
  signedBytes: Uint8Array;
  signatureBytes: Uint8Array;
  publicKey: KeyObject;
}): boolean {
  return splitReleaseSignatures(input.signatureBytes).some((signature) =>
    verify(null, input.signedBytes, input.publicKey, signature),
  );
}
