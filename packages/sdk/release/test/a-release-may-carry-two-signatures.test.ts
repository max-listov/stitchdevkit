import { describe, expect, test } from 'bun:test';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import {
  selectVerifiedReleaseSigningKey,
  type VerifiedReleaseKeyRing,
} from '../src/node/update/release-key-ring.ts';
import {
  isSignedByReleaseKey,
  splitReleaseSignatures,
} from '../src/node/update/release-signature.ts';
import { verifyGithubReleaseChecksums } from '../src/node/update/source-github-releases-signature.ts';

/*
 * While the release key is being changed a release is signed by the old key and by the new one, and
 * `SHA256SUMS.sig` holds both signatures in a row. A node that knows either key accepts it.
 */
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, pem: String(publicKey.export({ type: 'spki', format: 'pem' })) };
};
const [oldKey, newKey, foreign] = [keyPair(), keyPair(), keyPair()];
const sumsBytes = new TextEncoder().encode(`${'a'.repeat(64)}  stitchdevkit-1.2.3.tgz\n`);
const signedBy = (...keys: ReturnType<typeof keyPair>[]) =>
  new Uint8Array(
    Buffer.concat(keys.map(({ privateKey }) => sign(null, sumsBytes, privateKey))),
  );
const verified = (signatureBytes: Uint8Array, publicKeyPem: string) => {
  try {
    return verifyGithubReleaseChecksums({ sumsBytes, signatureBytes, publicKeyPem }).size;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe('a release signed by two keys', () => {
  test('is verified by a reader of either key, in either order', () => {
    for (const signature of [signedBy(oldKey, newKey), signedBy(newKey, oldKey)])
      for (const { pem } of [oldKey, newKey]) expect(verified(signature, pem)).toBe(1);
    expect(verified(signedBy(oldKey), oldKey.pem)).toBe(1);
  });

  test('is refused when neither signature is of the key, or one is over other bytes', () => {
    expect(verified(signedBy(oldKey, newKey), foreign.pem)).toContain(
      'invalid-signature',
    );
    expect(verified(signedBy(newKey), oldKey.pem)).toContain('invalid-signature');
    const other = new Uint8Array(
      Buffer.concat([
        sign(null, new TextEncoder().encode('other'), oldKey.privateKey),
        sign(null, sumsBytes, foreign.privateKey),
      ]),
    );
    expect(verified(other, oldKey.pem)).toContain('invalid-signature');
  });

  test('any other length is refused, a valid signature with a tail included', () => {
    const one = signedBy(oldKey);
    for (const size of [0, 63, 65, 127, 129, 192]) {
      const bytes = new Uint8Array(size);
      bytes.set(one.subarray(0, Math.min(size, one.byteLength)));
      expect(() => splitReleaseSignatures(bytes)).toThrow(
        'release-signature-length-invalid',
      );
      expect(verified(bytes, oldKey.pem)).toContain('invalid-signature');
    }
    expect(
      isSignedByReleaseKey({
        signedBytes: sumsBytes,
        signatureBytes: one,
        publicKey: createPublicKey(oldKey.pem),
      }),
    ).toBeTrue();
  });

  test('a key ring takes the active key of the two, and names the revoked one alone', () => {
    const entry = (keyId: string, pem: string, status: 'active' | 'revoked') => ({
      keyId,
      publicKeyPem: pem,
      status,
      notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2027-01-01T00:00:00.000Z',
    });
    const verifiedRing: VerifiedReleaseKeyRing = {
      ring: {
        schema: 'stitch-release-keys/v1',
        tool: 'stitchdevkit',
        version: 2,
        repository: 'example/app',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
        keys: [entry('old', oldKey.pem, 'revoked'), entry('new', newKey.pem, 'active')],
        revokedKeyIds: ['old'],
      },
      ringSha256: 'b'.repeat(64),
      rootKeyFingerprint: 'c'.repeat(64),
    };
    const now = new Date('2026-06-01T00:00:00.000Z');
    const select = (signatureBytes: Uint8Array) =>
      selectVerifiedReleaseSigningKey({ sumsBytes, signatureBytes, verifiedRing, now });
    expect(select(signedBy(oldKey, newKey)).keyId).toBe('new');
    expect(() => select(signedBy(oldKey))).toThrow('key-revoked');
  });
});
