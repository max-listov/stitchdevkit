import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';

const LSOF_TIMEOUT_MS = 10_000;
const LSOF_MAX_BYTES = 8 * 1024 * 1024;
const SOCKET_REALPATH_FALLBACK_CODES: ReadonlySet<string> = new Set([
  'EOPNOTSUPP',
  'ENOTSUP',
]);

export interface SingleInstanceState {
  readonly path: string;
  readonly exists: boolean;
  readonly listener: number | null;
}

export interface SocketListenerCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface FindSocketListenerOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly runLsof?: () => Promise<SocketListenerCommandResult>;
  readonly resolveRealpath?: (targetPath: string) => Promise<string>;
}

/** Default Unix socket path used by `tauri-plugin-single-instance` for `bundleId`. */
export function singleInstanceSocketPath(bundleId: string): string {
  return `/tmp/${bundleId.replaceAll('.', '_').replaceAll('-', '_')}_si.sock`;
}

function socketPathVariants(socketPath: string): readonly string[] {
  if (socketPath.startsWith('/private/tmp/')) {
    return [socketPath, socketPath.slice('/private'.length)];
  }
  if (socketPath.startsWith('/tmp/')) {
    return [socketPath, `/private${socketPath}`];
  }
  return [socketPath];
}

async function canonicalizeSocketPath(
  socketPath: string,
  resolvePath: (targetPath: string) => Promise<string> = realpath,
): Promise<string> {
  try {
    return await resolvePath(socketPath);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (
      !isMissing(error) &&
      (code === undefined || !SOCKET_REALPATH_FALLBACK_CODES.has(code))
    ) {
      throw error;
    }
  }
  const parent = path.dirname(socketPath);
  try {
    return path.join(await resolvePath(parent), path.basename(socketPath));
  } catch (error) {
    if (!isMissing(error)) throw error;
    return socketPath;
  }
}

/** Parse `lsof -nU -Fpn` output to locate the PID holding `socketPath` open. */
export function parseSocketListenerFromLsof(
  stdout: string,
  socketPath: string,
): number | null {
  let pid: number | null = null;
  const variants = socketPathVariants(socketPath);
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (
      pid !== null &&
      variants.some(
        (candidate) => line === `n${candidate}` || line.startsWith(`n${candidate} `),
      )
    ) {
      return pid;
    }
  }
  return null;
}

async function runDefaultLsof(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<SocketListenerCommandResult> {
  const outcome = await runFiniteCommand({
    argv: ['lsof', '-w', '-nU', '-Fpn'],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: LSOF_MAX_BYTES } },
    timeoutMs: LSOF_TIMEOUT_MS,
  });
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
}

/** Return the PID currently holding Unix domain socket `socketPath` open, or `null`. */
export async function findSocketListener(
  socketPath: string,
  options: FindSocketListenerOptions = {},
): Promise<number | null> {
  const result = options.runLsof
    ? await options.runLsof()
    : await runDefaultLsof(options.env);
  if (result.exitCode !== 0 && result.stdout.length === 0 && result.stderr.length > 0) {
    throw new Error(`lsof exited ${result.exitCode}: ${result.stderr.slice(-200)}`);
  }
  const canonical = await canonicalizeSocketPath(socketPath, options.resolveRealpath);
  const direct = parseSocketListenerFromLsof(result.stdout, canonical);
  if (direct !== null || canonical === socketPath) return direct;
  return parseSocketListenerFromLsof(result.stdout, socketPath);
}

/** Inspect whether the single-instance socket exists on disk and whether a live PID holds it. */
export async function inspectSingleInstance(
  socketPath: string,
  options: FindSocketListenerOptions = {},
): Promise<SingleInstanceState> {
  const [metadata, listener] = await Promise.all([
    lstatOrNull(socketPath),
    findSocketListener(socketPath, options),
  ]);
  return {
    path: socketPath,
    exists: metadata !== null,
    listener,
  };
}
