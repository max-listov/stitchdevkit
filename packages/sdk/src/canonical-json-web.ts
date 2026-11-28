import { canonicalJson } from './canonical-serialization.ts';

/** Browser SHA-256 uses exactly the native owner's canonical serialization. */
export async function canonicalDigest(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalJson(value)),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
