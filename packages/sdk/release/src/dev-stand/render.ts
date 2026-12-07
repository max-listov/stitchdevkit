import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  assertSingleLine,
  encodeArgv,
  encodeEnvironment,
  encodeScalar,
  encodeSystemdAbsolutePath,
} from '../supervisor/systemd-unit-values.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';

const DEV_STAND_OWNERSHIP_SECTION = '[X-StitchDevKit-DevStand]';

const POSIX_IDENTITY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Parsed ownership metadata read back from a unit's `[X-StitchDevKit-DevStand]` section. */
export interface DevStandOwnershipRecord {
  id: string;
  role: string;
  root: string;
  digest: string;
}

/** Deterministic rendered systemd `.slice` unit. */
export interface RenderedDevStandSlice {
  unit: string;
  contents: string;
  contentSha256: string;
}

/** Deterministic rendered systemd `.service` unit for one DEV stand role. */
export interface RenderedDevStandUnit {
  roleId: string;
  unit: string;
  cwd: string;
  executable: string;
  args: readonly string[];
  envFiles: readonly string[];
  afterUnits: readonly string[];
  contents: string;
  bodyDigest: string;
  contentSha256: string;
}

/** Complete pure rendering of a DEV stand's slice and role service units. */
export interface RenderedDevStandPlan {
  id: string;
  repoRoot: string;
  user: string;
  group: string;
  slice: RenderedDevStandSlice;
  units: RenderedDevStandUnit[];
}

/** Pure inputs required to render a DEV stand without consulting the host OS or systemd. */
export interface RenderDevStandPlanInput {
  declaration: DevStandDeclaration;
  /** Canonical absolute repository root path. */
  repoRoot: string;
  /** Explicit target POSIX account name for `User=`. */
  user: string;
  /** Explicit target POSIX group name for `Group=`. */
  group: string;
  /** Resolved absolute executable path keyed by `role.id`. */
  resolvedExecutables: Readonly<Record<string, string>>;
}

/** Validate syntax of a POSIX user or group name without performing host lookups. */
export function assertValidPosixIdentitySyntax(
  value: string,
  field: 'user' | 'group',
): string {
  if (!POSIX_IDENTITY_PATTERN.test(value) || value.includes('..')) {
    throw new DevStandRunnerRefusal(
      'dev-stand-identity-invalid',
      `${field} must be an explicit POSIX name matching /^[A-Za-z_][A-Za-z0-9_.-]*$/: ${value}`,
    );
  }
  return value;
}

function assertAbsolutePosixPath(value: string, label: string): string {
  if (
    value.length === 0 ||
    !value.startsWith('/') ||
    /[\0\r\n]/.test(value) ||
    value.endsWith('\\')
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `${label} must be a single-line absolute POSIX path: ${value}`,
    );
  }
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

function buildRolePathEnvironment(
  resolvedExecutable: string,
  roleCwd: string,
  repoRoot: string,
): string {
  const entries = [
    path.posix.dirname(resolvedExecutable),
    path.posix.join(roleCwd, 'node_modules', '.bin'),
    path.posix.join(repoRoot, 'node_modules', '.bin'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  return [...new Set(entries)].join(':');
}

function resolveRoleEnvFiles(
  declaration: DevStandDeclaration,
  role: DevStandRole,
  repoRoot: string,
): string[] {
  const relativeFiles: string[] = [];
  if (declaration.envFile !== undefined) relativeFiles.push(declaration.envFile);
  if (role.envFile !== undefined && role.envFile !== declaration.envFile) {
    relativeFiles.push(role.envFile);
  }
  return relativeFiles.map((relative) => path.posix.join(repoRoot, relative));
}

function renderRoleUnit(input: {
  declaration: DevStandDeclaration;
  role: DevStandRole;
  repoRoot: string;
  user: string;
  group: string;
  resolvedExecutable: string;
  roleUnitMap: ReadonlyMap<string, string>;
}): RenderedDevStandUnit {
  const { declaration, role, repoRoot, user, group, resolvedExecutable, roleUnitMap } =
    input;
  const unit = resolveDevStandRoleUnit(declaration.id, role);
  const roleCwd = role.cwd === '.' ? repoRoot : path.posix.join(repoRoot, role.cwd);
  const envFiles = resolveRoleEnvFiles(declaration, role, repoRoot);
  const afterUnits = [
    ...new Set(
      (role.dependsOn ?? []).map((dependencyId) => {
        const dependencyUnit = roleUnitMap.get(dependencyId);
        if (dependencyUnit === undefined) {
          throw new DevStandRunnerRefusal(
            'dev-stand-declaration-invalid',
            `role "${role.id}" depends on unknown role "${dependencyId}"`,
          );
        }
        return dependencyUnit;
      }),
    ),
  ].sort();

  const argv = [resolvedExecutable, ...role.command.args];
  for (const token of argv) assertSingleLine(token, 'ExecStart argument');

  const pathEnv = buildRolePathEnvironment(resolvedExecutable, roleCwd, repoRoot);
  const extraEnv = Object.entries(role.environment ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  );

  const linesWithoutDigest: string[] = [
    '[Unit]',
    `Description=${encodeScalar(`StitchDevKit DEV stand ${declaration.id} (${role.id})`, 'Description')}`,
    'After=network.target',
    ...afterUnits.map((depUnit) => `After=${depUnit}`),
    '',
    '[Service]',
    'Type=simple',
    `Slice=${declaration.slice}`,
    `User=${user}`,
    `Group=${group}`,
    `WorkingDirectory=${encodeSystemdAbsolutePath(roleCwd, 'WorkingDirectory')}`,
    ...envFiles.map(
      (file) => `EnvironmentFile=-${encodeSystemdAbsolutePath(file, 'EnvironmentFile')}`,
    ),
    `Environment=${encodeEnvironment('PATH', pathEnv)}`,
    ...extraEnv.map(([name, value]) => `Environment=${encodeEnvironment(name, value)}`),
    `ExecStart=${argv.map(encodeArgv).join(' ')}`,
    `Restart=${role.restart}`,
    ...(role.restart !== 'no' ? [`RestartSec=${role.restartSec}`] : []),
    'KillMode=control-group',
    `TimeoutStopSec=${role.stopTimeoutMs}ms`,
    ...(role.memoryMb !== undefined ? [`MemoryMax=${role.memoryMb}M`] : []),
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
    DEV_STAND_OWNERSHIP_SECTION,
    `Id=${encodeScalar(declaration.id, 'X-StitchDevKit-DevStand Id')}`,
    `Role=${encodeScalar(role.id, 'X-StitchDevKit-DevStand Role')}`,
    `Root=${encodeScalar(repoRoot, 'X-StitchDevKit-DevStand Root')}`,
  ];

  const bodyDigest = sha256Hex(`${linesWithoutDigest.join('\n')}\n`);
  const contents = `${[...linesWithoutDigest, `Digest=${bodyDigest}`].join('\n')}\n`;

  return {
    roleId: role.id,
    unit,
    cwd: roleCwd,
    executable: resolvedExecutable,
    args: [...role.command.args],
    envFiles,
    afterUnits,
    contents,
    bodyDigest,
    contentSha256: sha256Hex(contents),
  };
}

/** Render the base systemd `.slice` unit created when absent on a host. */
export function renderDevStandSlice(slice: string): RenderedDevStandSlice {
  const contents = `${[
    '[Unit]',
    `Description=${encodeScalar(`StitchDevKit managed DEV stands slice (${slice})`, 'Description')}`,
    '',
    '[Slice]',
    'MemoryAccounting=yes',
    'CPUAccounting=yes',
    '',
  ].join('\n')}`;
  return {
    unit: slice,
    contents,
    contentSha256: sha256Hex(contents),
  };
}

/** Render all systemd `.slice` and `.service` units for a DEV stand purely without host I/O. */
export function renderDevStandPlan(input: RenderDevStandPlanInput): RenderedDevStandPlan {
  const repoRoot = assertAbsolutePosixPath(input.repoRoot, 'repoRoot');
  const user = assertValidPosixIdentitySyntax(input.user, 'user');
  const group = assertValidPosixIdentitySyntax(input.group, 'group');
  const roleUnitMap = new Map(
    input.declaration.roles.map((role) => [
      role.id,
      resolveDevStandRoleUnit(input.declaration.id, role),
    ]),
  );

  const units = input.declaration.roles.map((role) => {
    const rawExecutable = input.resolvedExecutables[role.id];
    if (rawExecutable === undefined) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `no resolved executable path supplied for role "${role.id}"`,
      );
    }
    const resolvedExecutable = assertAbsolutePosixPath(
      rawExecutable,
      `resolved executable for role "${role.id}"`,
    );
    return renderRoleUnit({
      declaration: input.declaration,
      role,
      repoRoot,
      user,
      group,
      resolvedExecutable,
      roleUnitMap,
    });
  });

  return {
    id: input.declaration.id,
    repoRoot,
    user,
    group,
    slice: renderDevStandSlice(input.declaration.slice),
    units,
  };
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

/**
 * Parse `User=` and `Group=` from the `[Service]` section of an owned DEV stand unit file.
 * Rejects duplicate `[Service]` sections, trailing `\` line continuations, lines without `=`,
 * duplicate `User`/`Group` keys, or invalid POSIX identity syntax while permitting repeated
 * keys such as `Environment=` and `EnvironmentFile=`.
 */
export function parseInstalledDevStandServiceIdentity(
  contents: string | Uint8Array,
): { user: string; group: string } | null {
  const text =
    typeof contents === 'string'
      ? contents
      : new TextDecoder('utf-8', { fatal: false }).decode(contents);
  let insideService = false;
  let sawService = false;
  let user: string | undefined;
  let group: string | undefined;

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (trimmed === '[Service]') {
        if (sawService) return null;
        sawService = true;
        insideService = true;
      } else {
        insideService = false;
      }
      continue;
    }
    if (!insideService) continue;
    if (rawLine.replace(/\r$/, '').endsWith('\\')) return null;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex < 1) return null;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key === 'User') {
      if (user !== undefined) return null;
      user = value;
    } else if (key === 'Group') {
      if (group !== undefined) return null;
      group = value;
    }
  }
  if (!sawService || user === undefined || group === undefined) return null;
  if (
    !POSIX_IDENTITY_PATTERN.test(user) ||
    user.includes('..') ||
    !POSIX_IDENTITY_PATTERN.test(group) ||
    group.includes('..')
  ) {
    return null;
  }
  return { user, group };
}
