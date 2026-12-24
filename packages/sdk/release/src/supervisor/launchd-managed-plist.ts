import os from 'node:os';
import path from 'node:path';
import { type LaunchdPlistConfig, renderLaunchdPlist } from 'stitchkit/service-host';
import type { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { parseDotenvDocument } from '../cli/env-file.ts';
import type { SystemdSchedule } from '../contract/systemd-schedule.ts';
import { parsePlistDict } from '../desktop/plist.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { translateSystemdScheduleToLaunchd } from './launchd-schedule.ts';

/** LaunchAgent label prefix owned by `devkit-process` (quick-run) on macOS. */
export const QUICK_RUN_LAUNCHD_LABEL_PREFIX = 'com.stitchdevkit.process.';

/** LaunchAgent label prefix owned by `devkit-dev` (DEV stands) on macOS. */
export const DEV_STAND_LAUNCHD_LABEL_PREFIX = 'com.stitchdevkit.dev.';

/** Managed LaunchAgent owner families that stamp XML ownership comments onto plists. */
type ManagedLaunchdKind = 'quick-run' | 'dev-stand';

/** Canonical macOS LaunchAgent, log, policy, and state paths derived from `hostAppsPlatformPaths`. */
interface DarwinLaunchdPaths {
  readonly agentsDir: string;
  readonly logRoot: string;
  readonly policyDir: string;
  readonly stateRoot: string;
}

/** Stamped LaunchAgent plist contents paired with its body and full-file SHA-256 digests. */
interface StampedLaunchdPlist {
  readonly contents: string;
  readonly bodyDigest: string;
  readonly contentSha256: string;
}

/** Typed failure codes thrown when rendering or validating a managed LaunchAgent plist. */
type LaunchdPlistRefusalCode = 'launchd-plist-invalid' | 'launchd-env-file-invalid';

/** Structured failure thrown when a managed LaunchAgent plist cannot be rendered safely. */
export class LaunchdPlistRefusal extends Error {
  constructor(
    readonly code: LaunchdPlistRefusalCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'LaunchdPlistRefusal';
  }
}

/**
 * The signed program a managed LaunchAgent starts its command through, and the app it belongs to.
 *
 * macOS gives a background job, its Login Items row and every permission its processes ask for to
 * the program launchd starts. A command started directly (`bun`, `node`) is filed under whoever
 * signed that interpreter, and every project's job shares that row and its network grant. Started
 * through the signed StitchDevKit launcher, which spawns the command without disclaiming, with
 * `AssociatedBundleIdentifiers` naming the bundle, the job and its children are the app's.
 */
export interface ManagedLaunchdLauncher {
  /** The launcher inside the signed bundle (`…/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher`). */
  readonly executable: string;
  /** The bundle's `CFBundleIdentifier`, written as the job's `AssociatedBundleIdentifiers`. */
  readonly bundleIdentifier: string;
  /** Where the same launcher stood before it moved: a job that starts it there is ours to move. */
  readonly previousExecutable?: string;
  /** The command is the verified application's main executable and needs no wrapper. */
  readonly ownsCommand?: true;
}

/** Input contract for rendering a managed macOS LaunchAgent `.plist` XML document. */
interface RenderManagedLaunchdPlistInput {
  readonly label: string;
  /** The command the job runs; the launcher, when there is one, is put before it. */
  readonly programArguments: readonly [string, ...string[]];
  /** The signed launcher, or null for a job started directly (a plist read back for its contents). */
  readonly launcher: ManagedLaunchdLauncher | null;
  readonly workingDirectory: string;
  readonly homeDir?: string;
  readonly repoRoot?: string;
  readonly envFiles?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly port?: number | null;
  readonly runAtLoad: boolean;
  readonly keepAlive: LaunchdPlistConfig['keepAlive'];
  readonly throttleInterval?: number;
  readonly exitTimeoutSec?: number;
  readonly processType?: LaunchdPlistConfig['processType'];
  readonly schedule?: SystemdSchedule;
  readonly standardOutPath: string;
  readonly standardErrorPath: string;
}

const ANY_MANAGED_MARKER_PREFIX = /<!--\s*stitchdevkit-(?:quick-run|dev-stand):v1:/gu;
const HAS_MANAGED_MARKER = /<!--\s*stitchdevkit-(?:quick-run|dev-stand):v1:/u;
const BASE64_PAYLOAD_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

/** LaunchAgent label for a standalone quick-run process named `name`. */
export function quickRunLaunchdLabel(name: string): string {
  return `${QUICK_RUN_LAUNCHD_LABEL_PREFIX}${name}`;
}

/** LaunchAgent plist filename for a standalone quick-run process named `name`. */
export function quickRunLaunchdPlistFilename(name: string): string {
  return `${quickRunLaunchdLabel(name)}.plist`;
}

/** LaunchAgent label for a DEV stand role whose canonical service unit is `serviceUnit`. */
export function devStandLaunchdLabel(serviceUnit: string): string {
  const base = serviceUnit.endsWith('.service')
    ? serviceUnit.slice(0, -'.service'.length)
    : serviceUnit;
  return `${DEV_STAND_LAUNCHD_LABEL_PREFIX}${base}`;
}

/** LaunchAgent plist filename for a DEV stand role whose canonical service unit is `serviceUnit`. */
export function devStandLaunchdPlistFilename(serviceUnit: string): string {
  return `${devStandLaunchdLabel(serviceUnit)}.plist`;
}

/** Derive canonical macOS LaunchAgent, log, policy, and state paths from `hostAppsPlatformPaths`. */
export function defaultDarwinLaunchdPaths(options?: {
  homeDir?: string;
  targetRoot?: string;
}): DarwinLaunchdPaths {
  const platformPaths = hostAppsPlatformPaths({
    platform: 'darwin',
    ...(options?.homeDir !== undefined ? { homeDirectory: options.homeDir } : {}),
    ...(options?.targetRoot !== undefined ? { targetRoot: options.targetRoot } : {}),
  });
  const policyDir = path.dirname(platformPaths.profileFile);
  return {
    agentsDir: path.dirname(platformPaths.readServiceUnit),
    logRoot: platformPaths.residentLogRoot ?? path.join(policyDir, 'logs'),
    policyDir,
    stateRoot: platformPaths.stateRoot,
  };
}

function markerPrefix(kind: ManagedLaunchdKind): string {
  return `stitchdevkit-${kind}:v1:`;
}

function assertValidPlistXml(xml: string, context: string): void {
  try {
    parsePlistDict(xml);
  } catch (error) {
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      `${context} is not a valid XML property list`,
      { cause: error },
    );
  }
}

/**
 * Stamp a Base64-encoded XML-safe ownership comment immediately before `</plist>`.
 *
 * Standard Base64 uses `[A-Za-z0-9+/=]` and never emits `--`, preserving XML 1.0 comment
 * validity regardless of CLI arguments or metadata contents. `bodyDigest` hashes the exact
 * plist XML before the comment is inserted and is embedded as `digest` inside the payload.
 */
export function stampManagedLaunchdPlist(
  plistXml: string,
  kind: ManagedLaunchdKind,
  metadata: Readonly<Record<string, unknown>>,
): StampedLaunchdPlist {
  assertValidPlistXml(plistXml, 'input plist');
  if (HAS_MANAGED_MARKER.test(plistXml)) {
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'plist already contains a managed StitchDevKit ownership marker',
    );
  }
  const closingIndex = plistXml.lastIndexOf('</plist>');
  if (closingIndex < 0) {
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'plist XML is missing its closing </plist> tag',
    );
  }
  const bodyDigest = sha256Hex(plistXml);
  const payload = { ...metadata, digest: bodyDigest };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const comment = `<!-- ${markerPrefix(kind)}${encoded} -->`;
  const contents = `${plistXml.slice(0, closingIndex)}${comment}\n${plistXml.slice(closingIndex)}`;
  assertValidPlistXml(contents, 'stamped plist');
  return { contents, bodyDigest, contentSha256: sha256Hex(contents) };
}

function decodeStrictUtf8Base64(encoded: string): string | null {
  if (!BASE64_PAYLOAD_PATTERN.test(encoded) || encoded.length % 4 !== 0) {
    return null;
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // tolerates: invalid UTF-8 bytes in a corrupted marker yield null so the plist is unowned.
    return null;
  }
}

/**
 * Parse and verify an XML-safe ownership marker from a LaunchAgent plist.
 *
 * Returns `null` on missing, duplicate, or cross-kind markers, invalid XML, invalid Base64/JSON,
 * schema failure, or any byte modification to the plist body outside the marker comment.
 */
export function parseManagedLaunchdPlistOwnership<T extends { readonly digest: string }>(
  bytes: string | Uint8Array,
  kind: ManagedLaunchdKind,
  schema: z.ZodType<T>,
): T | null {
  let text: string;
  if (typeof bytes === 'string') {
    text = bytes;
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      // tolerates: non-UTF-8 plist bytes cannot carry a valid ownership record.
      return null;
    }
  }
  try {
    parsePlistDict(text);
  } catch {
    // tolerates: malformed plist XML fails closed as unowned.
    return null;
  }
  if ([...text.matchAll(ANY_MANAGED_MARKER_PREFIX)].length !== 1) return null;

  const exactPattern = new RegExp(
    `<!-- ${markerPrefix(kind)}([A-Za-z0-9+/=]+) -->\\n?`,
    'gu',
  );
  const kindMatches = [...text.matchAll(exactPattern)];
  if (kindMatches.length !== 1) return null;
  const match = kindMatches[0];
  const encoded = match?.[1];
  const matchIndex = match?.index;
  if (match === undefined || encoded === undefined || matchIndex === undefined) {
    return null;
  }

  const jsonText = decodeStrictUtf8Base64(encoded);
  if (jsonText === null) return null;

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(jsonText);
  } catch {
    // tolerates: malformed ownership JSON yields null so the plist is treated as unowned.
    return null;
  }

  const checked = schema.safeParse(rawPayload);
  if (!checked.success) return null;
  if (!Sha256HexSchema.safeParse(checked.data.digest).success) return null;

  const plistWithoutMarker =
    text.slice(0, matchIndex) + text.slice(matchIndex + match[0].length);
  return sha256Hex(plistWithoutMarker) === checked.data.digest ? checked.data : null;
}

/**
 * The body and the metadata of a plist owned as `kind`, the inverse of `stampManagedLaunchdPlist`:
 * stamping the body again with the metadata gives the same file. Null when the plist is not owned.
 */
export function unstampManagedLaunchdPlist(
  contents: string,
  kind: ManagedLaunchdKind,
): { body: string; metadata: Record<string, unknown> } | null {
  const marker = new RegExp(`<!-- ${markerPrefix(kind)}([A-Za-z0-9+/=]+) -->\\n?`, 'u');
  const found = marker.exec(contents);
  const encoded = found?.[1];
  if (found === null || encoded === undefined) return null;
  const jsonText = decodeStrictUtf8Base64(encoded);
  if (jsonText === null) return null;
  const body =
    contents.slice(0, found.index) + contents.slice(found.index + found[0].length);
  let payload: unknown;
  try {
    payload = JSON.parse(jsonText);
  } catch {
    // tolerates: a marker whose JSON does not parse belongs to no owner.
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload))
    return null;
  const metadata: Record<string, unknown> = {};
  let digest: unknown;
  for (const [key, value] of Object.entries(payload))
    if (key === 'digest') digest = value;
    else metadata[key] = value;
  return digest === sha256Hex(body) ? { body, metadata } : null;
}

/** Build a deterministic macOS `PATH` covering runtime binaries, repo shims, Homebrew, and system dirs. */
function buildDarwinLaunchdPathEnvironment(input: {
  readonly executable: string;
  readonly cwd: string;
  readonly repoRoot?: string;
  readonly homeDir: string;
  readonly includeCargoBin?: boolean;
}): string {
  const entries = [
    path.posix.dirname(input.executable),
    path.posix.join(input.cwd, 'node_modules', '.bin'),
    ...(input.repoRoot !== undefined
      ? [path.posix.join(input.repoRoot, 'node_modules', '.bin')]
      : []),
    path.posix.join(input.homeDir, '.bun', 'bin'),
    ...(input.includeCargoBin ? [path.posix.join(input.homeDir, '.cargo', 'bin')] : []),
    path.posix.join(input.homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return [...new Set(entries)].join(':');
}

/**
 * Load and merge dotenv files strictly without following symlinks.
 * Missing, symlinked, non-regular, oversized, or syntactically invalid files fail closed.
 */
async function loadLaunchdEnvFiles(
  envFiles: readonly string[],
): Promise<Record<string, string>> {
  const merged: Record<string, string> = {};
  for (const filePath of envFiles) {
    const read = await readBoundedRegularFileNoFollow(filePath);
    if (read.status === 'absent') {
      throw new LaunchdPlistRefusal(
        'launchd-env-file-invalid',
        `environment file does not exist: ${filePath}`,
      );
    }
    if (read.status === 'refused') {
      throw new LaunchdPlistRefusal('launchd-env-file-invalid', read.detail);
    }
    let parsed: Record<string, string>;
    try {
      parsed = await parseDotenvDocument(read.bytes, filePath);
    } catch (error) {
      throw new LaunchdPlistRefusal(
        'launchd-env-file-invalid',
        `invalid dotenv syntax in ${filePath}`,
        { cause: error },
      );
    }
    for (const [key, value] of Object.entries(parsed)) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Render a managed macOS LaunchAgent `.plist` wrapping `renderLaunchdPlist` from
 * `stitchkit/service-host`, merging `HOME`, macOS `PATH`, parsed `.env` files, explicit `env`,
 * optional `PORT`, `ExitTimeOut`, and `StartInterval`/`StartCalendarInterval`.
 *
 * The resulting XML is validated fail-closed via `parsePlistDict` before returning.
 */
export async function renderManagedLaunchdPlist(
  input: RenderManagedLaunchdPlistInput,
): Promise<string> {
  const homeDir = input.homeDir ?? os.homedir();
  const executable = input.programArguments[0];
  if (input.launcher?.ownsCommand && executable !== input.launcher.executable) {
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'Only the verified main executable may run under its application identifier',
    );
  }
  const fileEnv =
    input.envFiles !== undefined && input.envFiles.length > 0
      ? await loadLaunchdEnvFiles(input.envFiles)
      : {};

  const cargoBinDir = path.join(homeDir, '.cargo', 'bin');
  const includeCargoBin = (await statOrNull(cargoBinDir))?.isDirectory() ?? false;
  const mergedEnv: Record<string, string> = {
    HOME: homeDir,
    PATH: buildDarwinLaunchdPathEnvironment({
      executable,
      cwd: input.workingDirectory,
      ...(input.repoRoot !== undefined ? { repoRoot: input.repoRoot } : {}),
      homeDir,
      includeCargoBin,
    }),
    ...fileEnv,
  };
  if (input.port !== undefined && input.port !== null && input.env?.PORT === undefined) {
    mergedEnv.PORT = String(input.port);
  }
  if (input.env !== undefined) {
    for (const [key, value] of Object.entries(input.env)) {
      mergedEnv[key] = value;
    }
  }
  const sortedEnv = Object.fromEntries(
    Object.entries(mergedEnv).sort(([left], [right]) => left.localeCompare(right)),
  );

  if (input.exitTimeoutSec !== undefined) {
    if (!Number.isSafeInteger(input.exitTimeoutSec) || input.exitTimeoutSec < 1) {
      throw new LaunchdPlistRefusal(
        'launchd-plist-invalid',
        `exitTimeoutSec must be a positive integer (received ${input.exitTimeoutSec})`,
      );
    }
  }
  const launchdSchedule =
    input.schedule !== undefined
      ? translateSystemdScheduleToLaunchd(input.schedule)
      : undefined;

  let xml: string;
  try {
    xml = renderLaunchdPlist({
      label: input.label,
      programArguments:
        input.launcher === null || input.launcher.ownsCommand
          ? [...input.programArguments]
          : [input.launcher.executable, ...input.programArguments],
      ...(input.launcher === null
        ? {}
        : { associatedBundleIdentifiers: [input.launcher.bundleIdentifier] }),
      workingDirectory: input.workingDirectory,
      environmentVariables: sortedEnv,
      runAtLoad: input.runAtLoad,
      keepAlive: input.keepAlive,
      ...(input.throttleInterval !== undefined
        ? { throttleInterval: input.throttleInterval }
        : {}),
      ...(input.exitTimeoutSec !== undefined
        ? { exitTimeoutSec: input.exitTimeoutSec }
        : {}),
      ...(input.processType !== undefined ? { processType: input.processType } : {}),
      ...(launchdSchedule ?? {}),
      standardOutPath: input.standardOutPath,
      standardErrorPath: input.standardErrorPath,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      `failed to render LaunchAgent plist for label "${input.label}": ${detail}`,
      { cause: error },
    );
  }

  assertValidPlistXml(xml, `rendered plist for ${input.label}`);
  return xml;
}
