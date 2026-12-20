import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { readdirOrEmpty } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import {
  type DevStandBootPolicy,
  DevStandBootPolicySchema,
  LoopbackReadinessUrlSchema,
} from '../dev-stand/platform-schemas.ts';
import {
  type LaunchdQuickRunOwnership,
  parseLaunchdQuickRunOwnership,
} from '../supervisor/launchd-managed-ownership.ts';
import {
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
} from '../supervisor/launchd-managed-plist.ts';
import { encodeScalar } from '../supervisor/systemd-unit-values.ts';
import {
  DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS,
  MAX_QUICK_RUN_STOP_TIMEOUT_MS,
  MIN_QUICK_RUN_STOP_TIMEOUT_MS,
  QuickRunEnvironmentSchema,
  QuickRunNameSchema,
  type QuickRunProcessType,
  QuickRunProjectSchema,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  QuickRunRestartPolicySchema,
} from './contract.ts';

/** Ownership section stamped on every systemd `.service` unit created by quick-run. */
const QUICK_RUN_OWNERSHIP_SECTION = '[X-StitchDevKit-QuickRun]';

const PositiveIntStringSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform((value) => Number(value));

const QuickRunArgsJsonSchema = z.array(z.string()).max(64);
const QuickRunEnvJsonSchema = z.record(z.string().min(1), z.string());

/** Metadata recorded in `[X-StitchDevKit-QuickRun]` on a managed quick-run `.service` file. */
export interface QuickRunOwnershipRecord {
  name: string;
  project?: string;
  environment?: string;
  boot?: DevStandBootPolicy;
  readinessUrl?: string;
  cwd: string;
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  envFile: string | null;
  port: number | null;
  memoryMb: number;
  cpuPercent: number;
  restart: QuickRunRestartPolicy;
  stopTimeoutMs: number;
  processType?: QuickRunProcessType;
  digest: string;
}

/** Input metadata stamped into `[X-StitchDevKit-QuickRun]` before computing the digest. */
interface QuickRunOwnershipStamp {
  name: string;
  project?: string;
  environment?: string;
  boot?: DevStandBootPolicy;
  readinessUrl?: string;
  cwd: string;
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  envFile: string | null;
  port: number | null;
  memoryMb: number;
  cpuPercent: number;
  restart: QuickRunRestartPolicy;
  stopTimeoutMs?: number;
}

/** Append `[X-StitchDevKit-QuickRun]` ownership markers and a SHA-256 body digest to a unit. */
export function ownedByQuickRun(
  lines: readonly string[],
  stamp: QuickRunOwnershipStamp,
): { contents: string; bodyDigest: string; contentSha256: string } {
  const sortedEnv = Object.fromEntries(
    Object.entries(stamp.env).sort(([left], [right]) => left.localeCompare(right)),
  );
  const owned = [
    ...lines,
    QUICK_RUN_OWNERSHIP_SECTION,
    `Name=${encodeScalar(stamp.name, 'X-StitchDevKit-QuickRun Name')}`,
    `Cwd=${encodeScalar(stamp.cwd, 'X-StitchDevKit-QuickRun Cwd')}`,
    `Executable=${encodeScalar(stamp.executable, 'X-StitchDevKit-QuickRun Executable')}`,
    `Args=${encodeScalar(JSON.stringify(stamp.args), 'X-StitchDevKit-QuickRun Args')}`,
    ...(Object.keys(sortedEnv).length > 0
      ? [`Env=${encodeScalar(JSON.stringify(sortedEnv), 'X-StitchDevKit-QuickRun Env')}`]
      : []),
    ...(stamp.envFile !== null
      ? [`EnvFile=${encodeScalar(stamp.envFile, 'X-StitchDevKit-QuickRun EnvFile')}`]
      : []),
    ...(stamp.port !== null ? [`Port=${stamp.port}`] : []),
    `MemoryMb=${stamp.memoryMb}`,
    `CpuPercent=${stamp.cpuPercent}`,
    `RestartPolicy=${encodeScalar(stamp.restart, 'X-StitchDevKit-QuickRun RestartPolicy')}`,
    `StopTimeoutMs=${stamp.stopTimeoutMs ?? DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS}`,
    ...(stamp.project !== undefined
      ? [`Project=${encodeScalar(stamp.project, 'X-StitchDevKit-QuickRun Project')}`]
      : []),
    ...(stamp.environment !== undefined
      ? [
          `Environment=${encodeScalar(stamp.environment, 'X-StitchDevKit-QuickRun Environment')}`,
        ]
      : []),
    ...(stamp.boot === 'manual'
      ? [`Boot=${encodeScalar(stamp.boot, 'X-StitchDevKit-QuickRun Boot')}`]
      : []),
    ...(stamp.readinessUrl !== undefined
      ? [
          `ReadinessUrl=${encodeScalar(stamp.readinessUrl, 'X-StitchDevKit-QuickRun ReadinessUrl')}`,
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

function parseJsonScalar<T>(raw: string, schema: z.ZodType<T>): T | null {
  const decoded = decodeSystemdScalar(raw);
  if (decoded === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    // tolerates: malformed ownership metadata yields null so the unit is treated as unowned.
    return null;
  }
  const checked = schema.safeParse(parsed);
  return checked.success ? checked.data : null;
}

/**
 * Parse ownership markers from the `[X-StitchDevKit-QuickRun]` section of a systemd unit file.
 * Returns `null` when the section is absent, incomplete, malformed, or contains duplicate keys.
 */
export function parseQuickRunOwnership(
  contents: string | Uint8Array,
): QuickRunOwnershipRecord | null {
  const text =
    typeof contents === 'string'
      ? contents
      : new TextDecoder('utf-8', { fatal: false }).decode(contents);
  const lines = text.split('\n');
  let insideSection = false;
  let sawSection = false;
  const values = new Map<string, string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      if (line === QUICK_RUN_OWNERSHIP_SECTION) {
        if (sawSection) return null;
        sawSection = true;
        insideSection = true;
      } else {
        insideSection = false;
      }
      continue;
    }
    if (!insideSection) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex < 1) return null;
    const key = line.slice(0, eqIndex).trim();
    const rawValue = line.slice(eqIndex + 1).trim();
    if (values.has(key)) return null;
    values.set(key, rawValue);
  }

  if (!sawSection) return null;
  const rawName = values.get('Name');
  const rawCwd = values.get('Cwd');
  const rawExecutable = values.get('Executable');
  const rawArgs = values.get('Args');
  const rawMemoryMb = values.get('MemoryMb');
  const rawCpuPercent = values.get('CpuPercent');
  const rawRestart = values.get('RestartPolicy');
  const rawDigest = values.get('Digest');
  if (
    rawName === undefined ||
    rawCwd === undefined ||
    rawExecutable === undefined ||
    rawArgs === undefined ||
    rawMemoryMb === undefined ||
    rawCpuPercent === undefined ||
    rawRestart === undefined ||
    rawDigest === undefined
  ) {
    return null;
  }

  const name = decodeSystemdScalar(rawName);
  const cwd = decodeSystemdScalar(rawCwd);
  const executable = decodeSystemdScalar(rawExecutable);
  const args = parseJsonScalar(rawArgs, QuickRunArgsJsonSchema);
  const rawEnv = values.get('Env');
  const env = rawEnv === undefined ? {} : parseJsonScalar(rawEnv, QuickRunEnvJsonSchema);
  const rawEnvFile = values.get('EnvFile');
  const envFile = rawEnvFile === undefined ? null : decodeSystemdScalar(rawEnvFile);
  const rawPort = values.get('Port');
  const portParsed =
    rawPort === undefined ? null : PositiveIntStringSchema.safeParse(rawPort);
  const memoryParsed = PositiveIntStringSchema.safeParse(rawMemoryMb);
  const cpuParsed = PositiveIntStringSchema.safeParse(rawCpuPercent);
  const rawStopTimeoutMs = values.get('StopTimeoutMs');
  const stopTimeoutParsed =
    rawStopTimeoutMs === undefined
      ? null
      : PositiveIntStringSchema.safeParse(rawStopTimeoutMs);
  const rawProject = values.get('Project');
  const projectDecoded =
    rawProject === undefined ? undefined : decodeSystemdScalar(rawProject);
  const projectParsed =
    rawProject === undefined
      ? null
      : projectDecoded === null
        ? null
        : QuickRunProjectSchema.safeParse(projectDecoded);
  const rawEnvironment = values.get('Environment');
  const environmentDecoded =
    rawEnvironment === undefined ? undefined : decodeSystemdScalar(rawEnvironment);
  const environmentParsed =
    rawEnvironment === undefined
      ? null
      : environmentDecoded === null
        ? null
        : QuickRunEnvironmentSchema.safeParse(environmentDecoded);
  const rawBoot = values.get('Boot');
  const bootDecoded = rawBoot === undefined ? undefined : decodeSystemdScalar(rawBoot);
  const bootParsed =
    rawBoot === undefined
      ? null
      : bootDecoded === null
        ? null
        : DevStandBootPolicySchema.safeParse(bootDecoded);
  const rawReadinessUrl = values.get('ReadinessUrl');
  const readinessDecoded =
    rawReadinessUrl === undefined ? undefined : decodeSystemdScalar(rawReadinessUrl);
  const readinessParsed =
    rawReadinessUrl === undefined
      ? null
      : readinessDecoded === null
        ? null
        : LoopbackReadinessUrlSchema.safeParse(readinessDecoded);
  const restartDecoded = decodeSystemdScalar(rawRestart);
  const restartParsed = QuickRunRestartPolicySchema.safeParse(restartDecoded);
  const digestParsed = Sha256HexSchema.safeParse(rawDigest);

  if (
    name === null ||
    !QuickRunNameSchema.safeParse(name).success ||
    cwd === null ||
    !cwd.startsWith('/') ||
    executable === null ||
    executable.length === 0 ||
    args === null ||
    env === null ||
    (rawEnvFile !== undefined && (envFile === null || !envFile.startsWith('/'))) ||
    (portParsed !== null && (!portParsed.success || portParsed.data > 65_535)) ||
    !memoryParsed.success ||
    !cpuParsed.success ||
    !restartParsed.success ||
    (stopTimeoutParsed !== null &&
      (!stopTimeoutParsed.success ||
        stopTimeoutParsed.data < MIN_QUICK_RUN_STOP_TIMEOUT_MS ||
        stopTimeoutParsed.data > MAX_QUICK_RUN_STOP_TIMEOUT_MS)) ||
    (rawProject !== undefined && (projectParsed === null || !projectParsed.success)) ||
    (rawEnvironment !== undefined &&
      (environmentParsed === null || !environmentParsed.success)) ||
    (rawBoot !== undefined && (bootParsed === null || !bootParsed.success)) ||
    (rawReadinessUrl !== undefined &&
      (readinessParsed === null || !readinessParsed.success)) ||
    !digestParsed.success
  ) {
    return null;
  }

  return {
    name,
    ...(projectParsed?.success ? { project: projectParsed.data } : {}),
    ...(environmentParsed?.success ? { environment: environmentParsed.data } : {}),
    ...(bootParsed?.success ? { boot: bootParsed.data } : {}),
    ...(readinessParsed?.success ? { readinessUrl: readinessParsed.data } : {}),
    cwd,
    executable,
    args,
    env,
    envFile,
    port: portParsed === null ? null : portParsed.data,
    memoryMb: memoryParsed.data,
    cpuPercent: cpuParsed.data,
    restart: restartParsed.data,
    stopTimeoutMs:
      stopTimeoutParsed === null
        ? DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS
        : stopTimeoutParsed.data,
    digest: digestParsed.data,
  };
}

/** Read `User=` and `Group=` from the `[Service]` section of a rendered systemd `.service` unit. */
export function parseSystemdServiceIdentity(contents: string | Uint8Array): {
  user?: string;
  group?: string;
} {
  const text =
    typeof contents === 'string'
      ? contents
      : new TextDecoder('utf-8', { fatal: false }).decode(contents);
  let insideService = false;
  let user: string | undefined;
  let group: string | undefined;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      insideService = line === '[Service]';
      continue;
    }
    if (!insideService) continue;
    if (line.startsWith('User=') && user === undefined) {
      user = line.slice('User='.length).trim() || undefined;
    } else if (line.startsWith('Group=') && group === undefined) {
      group = line.slice('Group='.length).trim() || undefined;
    }
  }
  return {
    ...(user !== undefined ? { user } : {}),
    ...(group !== undefined ? { group } : {}),
  };
}

/** Verify an existing unit file carries valid `[X-StitchDevKit-QuickRun]` ownership for `expectedName`. */
export function verifyQuickRunOwnership(input: {
  unitPath: string;
  expectedName: string;
  bytes: Uint8Array;
}): QuickRunOwnershipRecord {
  const parsed = parseQuickRunOwnership(input.bytes);
  if (parsed === null) {
    throw new QuickRunRefusal(
      'quick-run-ownership-refused',
      `${input.unitPath} already exists and has no valid ${QUICK_RUN_OWNERSHIP_SECTION} ownership section`,
    );
  }
  if (parsed.name !== input.expectedName) {
    throw new QuickRunRefusal(
      'quick-run-ownership-refused',
      `${input.unitPath} is owned by ad-hoc process "${parsed.name}", not "${input.expectedName}"`,
    );
  }
  return parsed;
}

/** Verify an existing macOS LaunchAgent plist carries valid quick-run ownership for `expectedName`. */
export function verifyQuickRunLaunchdOwnership(input: {
  plistPath: string;
  expectedName: string;
  bytes: Uint8Array;
}): LaunchdQuickRunOwnership {
  const parsed = parseLaunchdQuickRunOwnership(input.bytes);
  if (parsed === null) {
    throw new QuickRunRefusal(
      'quick-run-ownership-refused',
      `${input.plistPath} already exists and has no valid stitchdevkit-quick-run ownership marker`,
    );
  }
  if (parsed.name !== input.expectedName) {
    throw new QuickRunRefusal(
      'quick-run-ownership-refused',
      `${input.plistPath} is owned by ad-hoc process "${parsed.name}", not "${input.expectedName}"`,
    );
  }
  return parsed;
}

/** Discovered quick-run unit or LaunchAgent file on disk. */
export interface OwnedQuickRunUnitFile {
  unit: string;
  path: string;
  ownership: QuickRunOwnershipRecord;
  contentSha256: string;
  logPath?: string;
}

/** Safely scan `systemdUnitDir` for regular `.service` files owned by quick-run. */
export async function scanOwnedQuickRunUnits(
  systemdUnitDir: string,
): Promise<OwnedQuickRunUnitFile[]> {
  const entries = await readdirOrEmpty(systemdUnitDir);
  const found: OwnedQuickRunUnitFile[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.service')) continue;
    const unitPath = path.join(systemdUnitDir, name);
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status !== 'present') continue;
    const ownership = parseQuickRunOwnership(read.bytes);
    if (ownership === null) continue;
    if (`${ownership.name}.service` !== name) continue;
    found.push({
      unit: name,
      path: unitPath,
      ownership,
      contentSha256: sha256Hex(read.bytes),
    });
  }
  return found;
}

/** Safely scan `launchdAgentsDir` for regular `.plist` LaunchAgent files owned by quick-run. */
export async function scanOwnedQuickRunLaunchdAgents(
  launchdAgentsDir: string,
): Promise<OwnedQuickRunUnitFile[]> {
  const entries = await readdirOrEmpty(launchdAgentsDir);
  const found: OwnedQuickRunUnitFile[] = [];
  for (const filename of entries.sort()) {
    if (!filename.endsWith('.plist')) continue;
    const plistPath = path.join(launchdAgentsDir, filename);
    const read = await readBoundedRegularFileNoFollow(plistPath);
    if (read.status !== 'present') continue;
    const ownership = parseLaunchdQuickRunOwnership(read.bytes);
    if (ownership === null) continue;
    if (quickRunLaunchdPlistFilename(ownership.name) !== filename) continue;
    found.push({
      unit: quickRunLaunchdLabel(ownership.name),
      path: plistPath,
      ownership,
      contentSha256: sha256Hex(read.bytes),
      logPath: ownership.logPath,
    });
  }
  return found;
}
