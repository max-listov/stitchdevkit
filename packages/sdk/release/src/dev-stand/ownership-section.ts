import { sha256Hex } from '../../../src/canonical-json.ts';
import { encodeScalar } from '../supervisor/systemd-unit-values.ts';

/** The section every unit a DEV stand writes carries, naming the stand, the role and the checkout. */
export const DEV_STAND_OWNERSHIP_SECTION = '[X-StitchDevKit-DevStand]';

const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Parsed ownership metadata read back from a unit's `[X-StitchDevKit-DevStand]` section. */
export interface DevStandOwnershipRecord {
  id: string;
  role: string;
  root: string;
  digest: string;
}

/** A unit body with the stand's ownership section and the digest of everything above it. */
export function ownedByStand(
  lines: readonly string[],
  standId: string,
  roleId: string,
  repoRoot: string,
): { contents: string; bodyDigest: string; contentSha256: string } {
  const owned = [
    ...lines,
    DEV_STAND_OWNERSHIP_SECTION,
    `Id=${encodeScalar(standId, 'X-StitchDevKit-DevStand Id')}`,
    `Role=${encodeScalar(roleId, 'X-StitchDevKit-DevStand Role')}`,
    `Root=${encodeScalar(repoRoot, 'X-StitchDevKit-DevStand Root')}`,
  ];
  const bodyDigest = sha256Hex(`${owned.join('\n')}\n`);
  const contents = `${[...owned, `Digest=${bodyDigest}`].join('\n')}\n`;
  return { contents, bodyDigest, contentSha256: sha256Hex(contents) };
}

function decodeSystemdScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  let decoded = '';
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index];
    if (character === '\\') {
      const next = inner[index + 1];
      if (next === '\\' || next === '"') {
        decoded += next;
        index += 1;
        continue;
      }
      return null;
    }
    if (character === '%') {
      if (inner[index + 1] === '%') {
        decoded += '%';
        index += 1;
        continue;
      }
      return null;
    }
    decoded += character;
  }
  return decoded;
}

/**
 * Parse ownership markers from the `[X-StitchDevKit-DevStand]` section of a systemd unit file.
 * Returns `null` when the section is absent, incomplete, malformed, or contains duplicate keys.
 */
export function parseDevStandOwnership(
  contents: string | Uint8Array,
): DevStandOwnershipRecord | null {
  const text =
    typeof contents === 'string'
      ? contents
      : new TextDecoder('utf-8', { fatal: false }).decode(contents);
  const lines = text.split('\n');
  let insideOwnership = false;
  let sawSection = false;
  const values = new Map<string, string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      if (line === DEV_STAND_OWNERSHIP_SECTION) {
        if (sawSection) return null;
        sawSection = true;
        insideOwnership = true;
      } else {
        insideOwnership = false;
      }
      continue;
    }
    if (!insideOwnership) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex < 1) return null;
    const key = line.slice(0, eqIndex).trim();
    const rawValue = line.slice(eqIndex + 1).trim();
    if (values.has(key)) return null;
    values.set(key, rawValue);
  }

  if (!sawSection) return null;
  const rawId = values.get('Id');
  const rawRole = values.get('Role');
  const rawRoot = values.get('Root');
  const rawDigest = values.get('Digest');
  if (
    rawId === undefined ||
    rawRole === undefined ||
    rawRoot === undefined ||
    rawDigest === undefined
  ) {
    return null;
  }
  const id = decodeSystemdScalar(rawId);
  const role = decodeSystemdScalar(rawRole);
  const root = decodeSystemdScalar(rawRoot);
  if (
    id === null ||
    id.length === 0 ||
    role === null ||
    role.length === 0 ||
    root === null ||
    !root.startsWith('/') ||
    !DIGEST_HEX_PATTERN.test(rawDigest)
  ) {
    return null;
  }
  return { id, role, root, digest: rawDigest };
}
