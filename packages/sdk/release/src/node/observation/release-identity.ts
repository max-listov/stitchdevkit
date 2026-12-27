import { createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';

export function digest(value: unknown): string {
  return canonicalDigest(value);
}

export function opaque(
  prefix: 'nro1' | 'nrr1' | 'nrl1' | 'nlc1' | 'nfc1',
  value: unknown,
): string {
  return `${prefix}_${createHash('sha256').update(canonicalJson(value)).digest('base64url')}`;
}

export function identityKey(identity: ReleaseObservationIdentity): string {
  return digest(identity);
}

export function indexFile(stateRoot: string): string {
  return path.join(stateRoot, 'index.json');
}
