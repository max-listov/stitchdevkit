import { sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { encodeScalar } from '../supervisor/systemd-unit-values.ts';
import {
  type DevStandLifecycle,
  DevStandLifecycleSchema,
  extractDevStandLifecycle,
} from './lifecycle-contract.ts';
import {
  type DevStandBootPolicy,
  DevStandBootPolicySchema,
  type DevStandDeploymentEnvironment,
  DevStandDeploymentEnvironmentSchema,
} from './platform-schemas.ts';

/** The section every unit a DEV stand writes carries, naming the stand, the role and the checkout. */
const DEV_STAND_OWNERSHIP_SECTION = '[X-StitchDevKit-DevStand]';

const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Parsed ownership metadata read back from a unit's `[X-StitchDevKit-DevStand]` section. */
export interface DevStandOwnershipRecord {
  id: string;
  role: string;
  root: string;
  environment?: DevStandDeploymentEnvironment;
  boot?: DevStandBootPolicy;
  digest: string;
}

/** Optional metadata stamped into `[X-StitchDevKit-DevStand]` when non-default. */
export interface DevStandOwnershipOptions {
  environment?: DevStandDeploymentEnvironment;
  boot?: DevStandBootPolicy;
}

/** A unit body with the stand's ownership section and the digest of everything above it. */
export function ownedByStand(
  lines: readonly string[],
  standId: string,
  roleId: string,
  repoRoot: string,
  lifecycle?: DevStandLifecycle,
  options?: DevStandOwnershipOptions,
): { contents: string; bodyDigest: string; contentSha256: string } {
  const effectiveLifecycle = extractDevStandLifecycle(lifecycle);
  const stampedEnvironment =
    options?.environment !== undefined && options.environment !== 'development'
      ? options.environment
      : undefined;
  const stampedBoot =
    options?.boot !== undefined && options.boot !== 'auto' ? options.boot : undefined;
  const owned = [
    ...lines,
    DEV_STAND_OWNERSHIP_SECTION,
    `Id=${encodeScalar(standId, 'X-StitchDevKit-DevStand Id')}`,
    `Role=${encodeScalar(roleId, 'X-StitchDevKit-DevStand Role')}`,
    `Root=${encodeScalar(repoRoot, 'X-StitchDevKit-DevStand Root')}`,
    ...(stampedEnvironment !== undefined
      ? [
          `Environment=${encodeScalar(
            stampedEnvironment,
            'X-StitchDevKit-DevStand Environment',
          )}`,
        ]
      : []),
    ...(stampedBoot !== undefined
      ? [`Boot=${encodeScalar(stampedBoot, 'X-StitchDevKit-DevStand Boot')}`]
      : []),
    ...(effectiveLifecycle !== undefined
      ? [
          `Lifecycle=${encodeScalar(
            canonicalJson(effectiveLifecycle),
            'X-StitchDevKit-DevStand Lifecycle',
          )}`,
        ]
      : []),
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
 * Whether a systemd service unit is a scheduled one-shot role (`Type=oneshot` without
 * `RemainAfterExit=yes`, paired with a `.timer` unit). A DEV job sets `Type=oneshot` together
 * with `RemainAfterExit=yes` and stays a service role without a timer.
 */
export function isScheduledOneshotUnit(contents: string | Uint8Array): boolean {
  const text =
    typeof contents === 'string'
      ? contents
      : new TextDecoder('utf-8', { fatal: false }).decode(contents);
  let hasOneshot = false;
  let hasRemainAfterExit = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === 'Type=oneshot') hasOneshot = true;
    else if (line === 'RemainAfterExit=yes') hasRemainAfterExit = true;
  }
  return hasOneshot && !hasRemainAfterExit;
}

type RawOwnershipSectionParse =
  | { status: 'absent' }
  | { status: 'invalid'; detail: string }
  | {
      status: 'present';
      ownership: DevStandOwnershipRecord;
      rawLifecycle: string | null;
    };

function parseOwnershipSectionRaw(
  contents: string | Uint8Array,
): RawOwnershipSectionParse {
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
        if (sawSection) {
          return { status: 'invalid', detail: 'duplicate ownership section' };
        }
        sawSection = true;
        insideOwnership = true;
      } else {
        insideOwnership = false;
      }
      continue;
    }
    if (!insideOwnership) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex < 1) {
      return {
        status: 'invalid',
        detail: 'malformed key=value line in ownership section',
      };
    }
    const key = line.slice(0, eqIndex).trim();
    const rawValue = line.slice(eqIndex + 1).trim();
    if (values.has(key)) {
      return { status: 'invalid', detail: `duplicate ${key} key in ownership section` };
    }
    values.set(key, rawValue);
  }

  if (!sawSection) return { status: 'absent' };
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
    return { status: 'invalid', detail: 'incomplete ownership section fields' };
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
    return { status: 'invalid', detail: 'malformed ownership scalar or digest' };
  }
  const rawEnvironment = values.get('Environment');
  let environment: DevStandDeploymentEnvironment | undefined;
  if (rawEnvironment !== undefined) {
    const decodedEnv = decodeSystemdScalar(rawEnvironment);
    const parsedEnv = DevStandDeploymentEnvironmentSchema.safeParse(decodedEnv);
    if (!parsedEnv.success) {
      return { status: 'invalid', detail: 'malformed ownership Environment field' };
    }
    environment = parsedEnv.data;
  }
  const rawBoot = values.get('Boot');
  let boot: DevStandBootPolicy | undefined;
  if (rawBoot !== undefined) {
    const decodedBoot = decodeSystemdScalar(rawBoot);
    const parsedBoot = DevStandBootPolicySchema.safeParse(decodedBoot);
    if (!parsedBoot.success) {
      return { status: 'invalid', detail: 'malformed ownership Boot field' };
    }
    boot = parsedBoot.data;
  }
  return {
    status: 'present',
    ownership: {
      id,
      role,
      root,
      ...(environment !== undefined ? { environment } : {}),
      ...(boot !== undefined ? { boot } : {}),
      digest: rawDigest,
    },
    rawLifecycle: values.get('Lifecycle') ?? null,
  };
}

/**
 * Parse ownership markers from the `[X-StitchDevKit-DevStand]` section of a systemd unit file.
 * Returns `null` when the section is absent, incomplete, malformed, or contains duplicate keys.
 */
export function parseDevStandOwnership(
  contents: string | Uint8Array,
): DevStandOwnershipRecord | null {
  const parsed = parseOwnershipSectionRaw(contents);
  return parsed.status === 'present' ? parsed.ownership : null;
}

/** Full fail-closed inspection of a unit's `[X-StitchDevKit-DevStand]` section and optional `Lifecycle=`. */
export type DevStandUnitInspection =
  | { status: 'absent' }
  | { status: 'invalid'; detail: string }
  | {
      status: 'valid';
      ownership: DevStandOwnershipRecord;
      lifecycle: DevStandLifecycle | null;
      lifecycleCanonical: string | null;
    };

/**
 * Inspect `[X-StitchDevKit-DevStand]` ownership and optional `Lifecycle=` metadata in one pass.
 * Returns `absent` for foreign units without the section, and `invalid` (fail-closed) when the
 * section is present but duplicated, malformed, or carries an invalid `Lifecycle=` value.
 */
export function inspectDevStandUnit(
  contents: string | Uint8Array,
): DevStandUnitInspection {
  const section = parseOwnershipSectionRaw(contents);
  if (section.status === 'absent') return section;
  if (section.status === 'invalid') return section;
  if (section.rawLifecycle === null) {
    return {
      status: 'valid',
      ownership: section.ownership,
      lifecycle: null,
      lifecycleCanonical: null,
    };
  }
  const decoded = decodeSystemdScalar(section.rawLifecycle);
  if (decoded === null) {
    return {
      status: 'invalid',
      detail: 'Lifecycle scalar is not valid quoted systemd text',
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decoded);
  } catch (error) {
    return {
      status: 'invalid',
      detail: `Lifecycle JSON is invalid: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = DevStandLifecycleSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      status: 'invalid',
      detail: `Lifecycle schema invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    };
  }
  const effective = extractDevStandLifecycle(parsed.data);
  if (effective === undefined) {
    return {
      status: 'valid',
      ownership: section.ownership,
      lifecycle: null,
      lifecycleCanonical: null,
    };
  }
  return {
    status: 'valid',
    ownership: section.ownership,
    lifecycle: effective,
    lifecycleCanonical: canonicalJson(effective),
  };
}
