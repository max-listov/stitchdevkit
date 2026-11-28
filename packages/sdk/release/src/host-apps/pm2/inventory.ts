import { lstat, readFile, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { isMissing, presenceOf } from '../../../../src/index.ts';
import {
  boundedEngineCommandPath,
  type CapturedCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
  type StageCommandBase,
} from '../../engine/command.ts';
import { parsePm2Jlist } from '../../foreign-text/pm2.ts';
import { pm2Home } from '../../supervisor/pm2-home.ts';
import type { HostAppsReadOptions } from '../read-options.ts';
import { Pm2ReadError, readPm2MonitorRows } from './pm2-rpc-read.ts';
import { inspectPm2HostProcesses } from './process.ts';
import { bindPm2ProcessScope, type Pm2ManagerScope } from './scope.ts';

export type Pm2InventoryUnavailable =
  | { status: 'unavailable'; reason: 'capture-failed'; cause: unknown }
  | { status: 'unavailable'; reason: 'nonzero-exit'; exitCode: number }
  | { status: 'unavailable'; reason: 'unparseable'; cause: unknown }
  /** The daemon's socket exists but could not be shown to be alive or dead, so nothing was run. */
  | { status: 'unavailable'; reason: 'daemon-unknown'; cause?: unknown }
  /** The daemon answered its socket and its own list could not be read from it; nothing was run. */
  | { status: 'unavailable'; reason: 'rpc-failed'; cause: unknown };

/**
 * The environment a `pm2` command runs in.
 *
 * `pm2` is a script with `#!/usr/bin/env node`, so it runs only where `node` is found. A
 * declared absolute `pm2Command` usually sits beside its `node` (a version manager, a
 * Homebrew prefix), and the bounded system path does not name that directory: `apps` then
 * answered `inventory-unavailable` with `env: node: No such file or directory` on a node
 * whose PM2 ran fine. So that directory goes first, ahead of the same bounded path; a bare
 * `pm2` keeps the bounded path alone, as before.
 */
export function pm2CommandEnvironment(
  command: string,
  scope?: Pm2ManagerScope,
): Pick<StageCommandBase, 'env' | 'envPolicy' | 'pathPolicy'> {
  if (scope && scope.osUid !== process.getuid?.())
    throw new Pm2ReadError('pm2-read-scope-invalid');
  if (!path.isAbsolute(command) && !scope) return { pathPolicy: 'bounded-system' };
  return {
    envPolicy: 'captured',
    env: {
      ...Bun.env,
      ...(scope
        ? {
            PM2_HOME: scope.managerScope,
            PM2_DAEMON_RPC_PORT: path.join(scope.managerScope, 'rpc.sock'),
            PM2_DAEMON_PUB_PORT: path.join(scope.managerScope, 'pub.sock'),
            PM2_INTERACTOR_RPC_PORT: path.join(scope.managerScope, 'interactor.sock'),
            PM2_PID_FILE_PATH: path.join(scope.managerScope, 'pm2.pid'),
          }
        : {}),
      PATH: [
        ...new Set([
          ...(path.isAbsolute(command) ? [path.dirname(command)] : []),
          ...boundedEngineCommandPath().split(path.delimiter),
        ]),
      ].join(path.delimiter),
    },
  };
}

/**
 * What a read of the PM2 daemon in `environment` can safely do: it answers, it is not there, or
 * that cannot be told.
 *
 * `pm2 jlist` against a home with no daemon starts one: a read that changes the host, leaves a
 * process nobody asked for and answers with a banner before its list. So the question is put to
 * the daemon's own socket, `<PM2_HOME>/rpc.sock`, by connecting to it and nothing else: a
 * connection that is accepted means a daemon answers, no socket (`ENOENT`) or one nobody
 * listens on (`ECONNREFUSED`, what a crashed daemon leaves behind) means there is none, and
 * everything else — a file that is not a socket, a refused permission, a path the platform cannot
 * connect to, silence — is `unknown`, which the caller answers without running `pm2`. The pid
 * file is not consulted: it can be unreadable, hold garbage or name a process that is not PM2,
 * and each of those used to read as "running". Without an explicit owner scope, the home is
 * `PM2_HOME`, else `<HOME>/.pm2`, else the native account's `.pm2` directory.
 */
type Pm2DaemonState = 'running' | 'absent' | 'unknown';

export async function pm2DaemonState(
  environment: Record<string, string | undefined> = Bun.env,
  timeoutMs = 2_000,
): Promise<Pm2DaemonState> {
  return (await probePm2DaemonSocket(pm2Home(environment), { timeoutMs })).status;
}

async function probePm2DaemonSocket(
  home: string,
  options: HostAppsReadOptions,
): Promise<{ status: Pm2DaemonState; cause?: unknown }> {
  options.signal?.throwIfAborted();
  const socketPath = path.join(home, 'rpc.sock');
  const socket = await presenceOf(() => lstat(socketPath));
  options.signal?.throwIfAborted();
  if (socket.status === 'unavailable') return { status: 'unknown', cause: socket.cause };
  if (socket.status === 'ok' && !socket.value.isSocket())
    return { status: 'unknown', cause: new Pm2ReadError('pm2-read-scope-invalid') };
  return await new Promise((resolve, reject) => {
    const connection = createConnection(socketPath);
    let settled = false;
    const finish = (status: Pm2DaemonState, cause?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      connection.destroy();
      resolve({ status, ...(cause === undefined ? {} : { cause }) });
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      connection.destroy();
      reject(options.signal?.reason);
    };
    const timer = setTimeout(
      () => finish('unknown', new Pm2ReadError('pm2-read-timeout')),
      options.timeoutMs ?? 2_000,
    );
    options.signal?.addEventListener('abort', abort, { once: true });
    connection.once('connect', () => finish('running'));
    connection.once('error', (error: NodeJS.ErrnoException) =>
      finish(
        isMissing(error) || error.code === 'ECONNREFUSED' ? 'absent' : 'unknown',
        error,
      ),
    );
    if (options.signal?.aborted) abort();
  });
}

/**
 * Where `command` is PM2 itself: its real path is `bin/pm2` of the `pm2` package. The daemon's
 * socket is PM2's own layout, so only PM2 is read through it; any other program named as the
 * node's `pm2Command` answers for itself, and `null` says so.
 */
async function pm2Itself(command: string): Promise<string | null> {
  const located = path.isAbsolute(command)
    ? command
    : Bun.which(command, { PATH: boundedEngineCommandPath() });
  if (!located) return null;
  // tolerates: a command whose path cannot be resolved; it is then not PM2's own file layout.
  const real = await realpath(located).catch(() => null);
  if (!real) return null;
  const manifest = await presenceOf(() =>
    readFile(path.join(path.dirname(real), '..', 'package.json'), 'utf8'),
  );
  if (manifest.status !== 'ok') return null;
  try {
    return JSON.parse(manifest.value)?.name === 'pm2' ? located : null;
  } catch {
    // tolerates: a manifest that is not JSON belongs to no PM2 package.
    return null;
  }
}

/** What reading PM2's own daemon came to, without its command line ever being run. */
type Pm2DaemonRead =
  | { status: 'not-pm2' }
  | { status: 'absent' }
  | { status: 'unknown'; cause?: unknown }
  | { status: 'running'; rows: unknown; scope?: Pm2ManagerScope }
  | { status: 'rpc-failed'; cause: unknown };

/**
 * The daemon's list, read from the daemon itself.
 *
 * `pm2 jlist` after a socket that answered still had a window: a daemon that ended between the
 * two was started again by `jlist`. So the list is asked over the same socket, by the RPC reader
 * the node's control plane already uses (`readPm2MonitorRows`), which connects once, never
 * retries and never starts anything. The home is the real path of PM2's own home and the
 * reader checks it belongs to this user; any failure of that read is `rpc-failed`, never a
 * reason to fall back to the command line.
 */
export async function readPm2Daemon(input: {
  executable: string;
  environment?: Record<string, string | undefined>;
  scope?: Pm2ManagerScope;
  options?: HostAppsReadOptions;
}): Promise<Pm2DaemonRead> {
  const environment = input.environment ?? Bun.env;
  input.options?.signal?.throwIfAborted();
  try {
    const home = input.scope?.managerScope ?? pm2Home(environment);
    const state = await probePm2DaemonSocket(home, {
      timeoutMs: Math.min(input.options?.timeoutMs ?? 2_000, 2_000),
      ...(input.options?.signal ? { signal: input.options.signal } : {}),
    });
    if (state.status === 'absent') return { status: 'absent' };
    if (state.status === 'unknown')
      return {
        status: 'unknown',
        ...(state.cause === undefined ? {} : { cause: state.cause }),
      };
    const uid = input.scope?.osUid ?? process.getuid?.();
    if (uid === undefined)
      return {
        status: 'unknown',
        cause: new Pm2ReadError('pm2-read-scope-invalid'),
      };
    /* Explicit owner scopes are passed unchanged: canonicalization must not hide a symlink. */
    const managerScope = input.scope?.managerScope ?? (await realpath(home));
    return {
      status: 'running',
      scope: { managerScope, osUid: uid },
      rows: await readPm2MonitorRows({
        managerScope,
        osUid: uid,
        executable: input.executable,
        timeoutMs: Math.min(input.options?.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS, 60_000),
        ...(input.options?.signal ? { signal: input.options.signal } : {}),
      }),
    };
  } catch (cause) {
    input.options?.signal?.throwIfAborted();
    return { status: 'rpc-failed', cause };
  }
}

/** The daemon read for the PM2 a read runs: PM2's own daemon when `command` is PM2 itself. */
export function pm2DaemonProbe(
  command: string,
  scope?: Pm2ManagerScope,
): (options?: HostAppsReadOptions) => Promise<Pm2DaemonRead> {
  return async (options) => {
    const executable = await pm2Itself(command);
    if (executable === null)
      return scope
        ? {
            status: 'rpc-failed',
            cause: new Pm2ReadError('pm2-read-package-unverified'),
          }
        : { status: 'not-pm2' };
    return await readPm2Daemon({
      executable,
      ...(scope ? { scope } : {}),
      ...(options ? { options } : {}),
    });
  };
}

/**
 * One bounded manager read and parser; adapters decide whether rejected neighbours permit reads or mutation.
 * With `daemon`, PM2 itself is never run: a home whose daemon is not running answers an empty
 * list (the list a freshly started daemon would print, and no daemon started to print it), a
 * running daemon answers its list over its own socket, and a home that cannot be told or read
 * answers `daemon-unknown` or `rpc-failed`. Only a `pm2Command` that is not PM2 is run, as itself.
 */
export async function readPm2HostInventory(input: {
  capture: StageCapture;
  command: string;
  options?: HostAppsReadOptions;
  daemon?: (options?: HostAppsReadOptions) => Promise<Pm2DaemonRead>;
}): Promise<
  | ({ status: 'ok'; scope?: Pm2ManagerScope } & ReturnType<
      typeof inspectPm2HostProcesses
    >)
  | Pm2InventoryUnavailable
> {
  input.options?.signal?.throwIfAborted();
  if (input.daemon) {
    const daemon = await input.daemon(input.options);
    input.options?.signal?.throwIfAborted();
    if (daemon.status === 'absent')
      return { status: 'ok', ...inspectPm2HostProcesses([]) };
    if (daemon.status === 'unknown')
      return {
        status: 'unavailable',
        reason: 'daemon-unknown',
        ...(daemon.cause === undefined ? {} : { cause: daemon.cause }),
      };
    if (daemon.status === 'rpc-failed')
      return { status: 'unavailable', reason: 'rpc-failed', cause: daemon.cause };
    if (daemon.status === 'running') {
      try {
        const inspected = inspectPm2HostProcesses(daemon.rows);
        if (daemon.scope)
          for (const process of inspected.processes)
            bindPm2ProcessScope(process, daemon.scope);
        return {
          status: 'ok',
          ...inspected,
          ...(daemon.scope ? { scope: daemon.scope } : {}),
        };
      } catch (cause) {
        return { status: 'unavailable', reason: 'unparseable', cause };
      }
    }
  }
  let result: CapturedCommand;
  try {
    result = await input.capture({
      command: input.command,
      args: ['jlist'],
      cwd: '/',
      ...pm2CommandEnvironment(input.command),
      descendants: 'terminate-after-leader',
      ...input.options,
      timeoutMs: input.options?.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  } catch (cause) {
    input.options?.signal?.throwIfAborted();
    return { status: 'unavailable', reason: 'capture-failed', cause };
  }
  input.options?.signal?.throwIfAborted();
  if (result.exitCode !== 0)
    return { status: 'unavailable', reason: 'nonzero-exit', exitCode: result.exitCode };
  try {
    return { status: 'ok', ...inspectPm2HostProcesses(parsePm2Jlist(result.stdout)) };
  } catch (cause) {
    return { status: 'unavailable', reason: 'unparseable', cause };
  }
}
