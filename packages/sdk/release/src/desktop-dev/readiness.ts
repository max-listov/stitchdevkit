import { type FileHandle, open } from 'node:fs/promises';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isMissing, lstatOrNull, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { listProcessTable, type ProcessTableEntry } from './app-process.ts';
import { httpUrlSchema } from './contract.ts';
import { parseGroupRecord } from './process-group.ts';
import type { DevServerHttpProbeResult } from './vite-probe.ts';

const LSOF_TIMEOUT_MS = 10_000;
const LSOF_MAX_BYTES = 1024 * 1024;
const LOG_TAIL_CHUNK_BYTES = 16 * 1024;
const LOG_TAIL_MAX_BYTES = 4 * 1024 * 1024;
const NATIVE_BUILD_PATTERN =
  /(?:^|\/)(?:cargo|rustc|swift|swift-build|swift-driver|swift-frontend|swiftc)(?:\s|$)/u;

const DevOverlaySchema = z.object({
  build: z.object({
    devUrl: httpUrlSchema('build.devUrl'),
  }),
});

/** Read `build.devUrl` from a Tauri/desktop dev overlay JSON file, or `null` when absent. */
export async function readDevOverlayUrl(overlayPath: string): Promise<string | null> {
  const text = await readTextOrNull(overlayPath);
  if (text === null) return null;
  const parsed = DevOverlaySchema.parse(parseJsonOrNull(text));
  return parsed.build.devUrl;
}

/** Whether a process command line represents an active Rust/Swift native compilation step. */
export function isNativeBuildCommand(command: string): boolean {
  return NATIVE_BUILD_PATTERN.test(command);
}

/** Observed native build or Cargo lock contention state during stack startup/restart. */
export type BuildActivityStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'building'; readonly detail: string }
  | {
      readonly kind: 'cargo-lock';
      readonly holderPids: readonly number[];
      readonly detail: string;
    };

export interface InspectBuildActivityOptions {
  readonly groupFile: string;
  readonly cargoLockFiles?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly listProcesses?: () => Promise<readonly ProcessTableEntry[]>;
  readonly lockHoldersOf?: (lockFiles: readonly string[]) => Promise<readonly number[]>;
}

/** Parse PIDs from `lsof -F p` output into a sorted unique list. */
export function parseLsofPids(stdout: string): number[] {
  const pids = new Set<number>();
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('p')) continue;
    const pid = Number(line.slice(1).trim());
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids].sort((left, right) => left - right);
}

async function queryLockHolders(
  lockFiles: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<number[]> {
  const existing: string[] = [];
  for (const file of lockFiles) {
    if ((await lstatOrNull(file)) !== null) existing.push(file);
  }
  if (existing.length === 0) return [];
  const outcome = await runFiniteCommand({
    argv: ['lsof', '-w', '-nP', '-F', 'p', '--', ...existing],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: LSOF_MAX_BYTES } },
    timeoutMs: LSOF_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0 && outcome.stdout.byteLength === 0) {
    const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
    if (stderr.length > 0) {
      throw new Error(
        `lsof failed inspecting lock files (exit ${outcome.exitCode ?? outcome.signal}): ${stderr.slice(-200)}`,
      );
    }
    return [];
  }
  return parseLsofPids(
    commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  );
}

/**
 * Inspect whether the owner's process group is compiling native code (`cargo`/`rustc`/`swift*`)
 * or waiting on a Cargo package/build lock file held by another process.
 */
export async function inspectBuildActivity(
  options: InspectBuildActivityOptions,
): Promise<BuildActivityStatus> {
  const groupText = await readTextOrNull(options.groupFile);
  if (groupText !== null) {
    const group = parseGroupRecord(groupText).pid;
    const rows = options.listProcesses
      ? await options.listProcesses()
      : await listProcessTable(options.env);
    const builder = rows.find(
      (row) => row.pgid === group && isNativeBuildCommand(row.command),
    );
    if (builder !== undefined) {
      return {
        kind: 'building',
        detail: `pid ${builder.pid}: ${builder.command.slice(0, 120)}`,
      };
    }
  }
  const lockFiles = options.cargoLockFiles ?? [];
  if (lockFiles.length > 0) {
    const holders = options.lockHoldersOf
      ? await options.lockHoldersOf(lockFiles)
      : await queryLockHolders(lockFiles, options.env);
    if (holders.length > 0) {
      return {
        kind: 'cargo-lock',
        holderPids: holders,
        detail: `Cargo lock held by pid ${holders.join(', ')}`,
      };
    }
  }
  return { kind: 'idle' };
}

export interface ReadinessProbes {
  appPids(): readonly number[] | Promise<readonly number[]>;
  url(): string | null | Promise<string | null>;
  probeServer(url: string): Promise<DevServerHttpProbeResult>;
  buildActivity(): BuildActivityStatus | Promise<BuildActivityStatus>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(message: string): void;
}

export interface ReadinessLimits {
  readonly pollMs: number;
  readonly idleMs: number;
  readonly totalMs: number;
}

export const DEFAULT_READINESS_LIMITS: ReadinessLimits = {
  pollMs: 500,
  idleMs: 90_000,
  totalMs: 30 * 60_000,
};

export interface WaitForDesktopDevReadyOptions {
  readonly limits?: ReadinessLimits;
  /** PIDs observed before a restart; never accepted as proof that the new app started. */
  readonly excludeAppPids?: readonly number[];
}

export type DesktopDevReadinessResult =
  | {
      readonly ready: true;
      readonly appPid: number;
      readonly url: string;
      readonly elapsedMs: number;
    }
  | {
      readonly ready: false;
      readonly elapsedMs: number;
      readonly reason: string;
    };

function formatNotReadyReason(
  allAppPids: readonly number[],
  freshAppPid: number | null,
  url: string | null,
  probe: DevServerHttpProbeResult | null,
): string {
  if (freshAppPid === null) {
    if (allAppPids.length > 0) {
      return `only previous app pid(s) ${allAppPids.join(', ')} are running; new app has not started`;
    }
    return 'the app is not running';
  }
  if (url === null) return 'the dev server address is not available yet';
  if (probe?.status === 'refused') return `dev server refuses connections at ${url}`;
  return `dev server is silent at ${url}`;
}

/**
 * Wait until a fresh desktop app PID (excluding `excludeAppPids`) is running and the dev server
 * answers HTTP requests. Active native builds and Cargo lock contention extend the idle deadline
 * and emit periodic progress diagnostics.
 */
export async function waitForDesktopDevReady(
  probes: ReadinessProbes,
  options: WaitForDesktopDevReadyOptions = {},
): Promise<DesktopDevReadinessResult> {
  const limits = options.limits ?? DEFAULT_READINESS_LIMITS;
  const excluded = new Set(options.excludeAppPids ?? []);
  const start = probes.now();
  let idleSince = start;
  let lastReportedAt: number | null = null;
  let lastActivityKind: BuildActivityStatus['kind'] = 'idle';

  for (;;) {
    const now = probes.now();
    const allPids = await probes.appPids();
    const freshAppPid = allPids.find((pid) => !excluded.has(pid)) ?? null;
    const url = await probes.url();
    const probe = url === null ? null : await probes.probeServer(url);

    if (freshAppPid !== null && url !== null && probe?.status === 'answered') {
      return {
        ready: true,
        appPid: freshAppPid,
        url,
        elapsedMs: Math.max(0, probes.now() - start),
      };
    }

    const activity = await probes.buildActivity();
    if (activity.kind === 'building' || activity.kind === 'cargo-lock') {
      idleSince = now;
      const switched = activity.kind !== lastActivityKind;
      const duePeriodic = lastReportedAt === null || now - lastReportedAt >= 60_000;
      if (switched || duePeriodic) {
        lastReportedAt = now;
        const seconds = Math.round((now - start) / 1_000);
        if (activity.kind === 'cargo-lock') {
          probes.log(`waiting on Cargo lock (${seconds} s): ${activity.detail}`);
        } else {
          probes.log(
            `native build in progress (${seconds} s): ${activity.detail}; waiting for the app`,
          );
        }
      }
    }
    lastActivityKind = activity.kind;

    const baseReason = formatNotReadyReason(allPids, freshAppPid, url, probe);
    if (now - idleSince >= limits.idleMs) {
      return {
        ready: false,
        elapsedMs: now - start,
        reason: `${baseReason} after ${Math.round(limits.idleMs / 1_000)} s without build activity`,
      };
    }
    if (now - start >= limits.totalMs) {
      return {
        ready: false,
        elapsedMs: now - start,
        reason: `${baseReason} after ${Math.round(limits.totalMs / 60_000)} min`,
      };
    }
    await probes.sleep(limits.pollMs);
  }
}

/** Return the last `lines` lines of `file`, or a placeholder when the log does not exist yet. */
export async function readLogTail(file: string, lines = 40): Promise<string> {
  const count = Math.floor(lines);
  let handle: FileHandle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (isMissing(error)) return `(no ${file})`;
    throw error;
  }
  try {
    if (count <= 0) return '';
    const { size } = await handle.stat();
    if (size === 0) return '';
    const floorOffset = Math.max(0, size - LOG_TAIL_MAX_BYTES);
    let position = size;
    let newlinesFound = 0;
    let checkTrailingNewline = true;
    const chunks: Buffer[] = [];
    while (position > floorOffset) {
      const chunkLength = Math.min(LOG_TAIL_CHUNK_BYTES, position - floorOffset);
      position -= chunkLength;
      const buffer = Buffer.allocUnsafe(chunkLength);
      let filled = 0;
      while (filled < chunkLength) {
        const { bytesRead } = await handle.read(
          buffer,
          filled,
          chunkLength - filled,
          position + filled,
        );
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const slice = filled === chunkLength ? buffer : buffer.subarray(0, filled);
      let scanFrom = slice.length - 1;
      if (checkTrailingNewline) {
        checkTrailingNewline = false;
        if (scanFrom >= 0 && slice[scanFrom] === 0x0a) {
          scanFrom -= 1;
        }
      }
      let startIndex = -1;
      for (let index = scanFrom; index >= 0; index -= 1) {
        if (slice[index] === 0x0a) {
          newlinesFound += 1;
          if (newlinesFound === count) {
            startIndex = index + 1;
            break;
          }
        }
      }
      if (startIndex >= 0) {
        chunks.push(slice.subarray(startIndex));
        break;
      }
      chunks.push(slice);
    }
    chunks.reverse();
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close();
  }
}
