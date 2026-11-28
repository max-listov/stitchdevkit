import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './canonical-json.ts';
import { canonicalJson } from './canonical-serialization.ts';
import { writeFileExactMode } from './exact-mode-file.ts';

export function releaseOriginKeyId(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  return sha256Hex(key.export({ type: 'spki', format: 'der' }));
}

export function releaseOriginPublicKey(privateKeyPem: string): string {
  const pem = createPublicKey(createPrivateKey(privateKeyPem)).export({
    type: 'spki',
    format: 'pem',
  });
  /*
   * PEM is always text, but some Node typings declare this overload as
   * `string | Buffer` and others as `string`; a consumer whose `tsc` includes
   * the shipped source under the first was refused on this line. `String`
   * holds under both, and a Buffer of PEM converts to the same text.
   */
  return String(pem);
}

export function signReleaseOriginValue(value: unknown, privateKeyPem: string): string {
  return sign(null, Buffer.from(canonicalJson(value)), privateKeyPem).toString('base64');
}

export function verifyReleaseOriginValue(
  value: unknown,
  signature: string,
  publicKeyPem: string,
): boolean {
  return verify(
    null,
    Buffer.from(canonicalJson(value)),
    publicKeyPem,
    Buffer.from(signature, 'base64'),
  );
}

export async function generateReleaseOriginIdentity(input: {
  privateKeyPath: string;
  publicKeyPath: string;
}): Promise<{ keyId: string }> {
  await Promise.all([
    mkdir(path.dirname(input.privateKeyPath), { recursive: true }),
    mkdir(path.dirname(input.publicKeyPath), { recursive: true }),
  ]);
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writeFileExactMode(input.privateKeyPath, pair.privateKey, {
    mode: 0o600,
    flag: 'wx',
  });
  await writeFileExactMode(input.publicKeyPath, pair.publicKey, {
    mode: 0o644,
    flag: 'wx',
  });
  return { keyId: releaseOriginKeyId(pair.publicKey) };
}

export async function readReleaseOriginPrivateKey(file: string): Promise<string> {
  return readFile(file, 'utf8');
}

export async function readReleaseOriginPrivateKeySecure(input: {
  file: string;
  expectedUid: number;
  maxBytes?: number;
}): Promise<string> {
  const handle = await open(
    input.file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    const maxBytes = input.maxBytes ?? 16_384;
    if (!metadata.isFile() || metadata.uid !== input.expectedUid) {
      throw new Error(
        'Origin private key must be a regular file owned by the release owner',
      );
    }
    if ((metadata.mode & 0o077) !== 0 || metadata.size < 1 || metadata.size > maxBytes) {
      throw new Error('Origin private key permissions or size are unsafe');
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

export async function readReleaseOriginPublicKey(file: string): Promise<string> {
  return readFile(file, 'utf8');
}
