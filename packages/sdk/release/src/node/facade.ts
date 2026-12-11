import {
  createWireClient,
  defaultWireSocketPath,
  type WireClient,
} from '@stitchwire/client';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import {
  type LocalLaunchdReadOptions,
  readLocalLaunchdNodeApps,
  readLocalLaunchdTargetLogs,
} from './facade-local-launchd.ts';
import { createNodeObservationWireDelivery } from './observation/wire-client.ts';
import type {
  NodeAppsFilter,
  NodeAppsReadResult,
  NodeTargetLogsClientInput,
  NodeTargetLogsReadResult,
} from './read/apps-logs-facade.ts';
import {
  readNodeAppsFromClient,
  readNodeTargetLogsFromClient,
} from './read/apps-logs-facade.ts';
import {
  createNodeReadOnlyClient,
  type NodeReadOnlyClient,
} from './read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from './read/read-only-local.ts';
import { wireAgentSocketOf } from './service/wire-agent-state.ts';
import { createFittingWireClient } from './service/wire-client-socket.ts';

type FacadeWireClient = Pick<WireClient, 'invokeService' | 'stream'>;

/** Shared transport routing options for high-level node reads. */
export interface NodeFacadeTransportOptions extends LocalLaunchdReadOptions {
  /** Remote StitchWire node identifier (e.g. `'dev'`, `'prod'`). Omit to read the local node. */
  readonly node?: string;
  /** Optional pre-connected StitchWire client for remote reads (caller keeps ownership). */
  readonly wireClient?: FacadeWireClient;
  /** Override local StitchWire agent Unix socket path for remote `node` reads. */
  readonly wireSocketPath?: string;
  /** Override local resident node-read Unix socket path on Linux. */
  readonly socketPath?: string;
  /** Optional pre-built read-only client (primarily for custom transports or tests). */
  readonly client?: NodeReadOnlyClient;
  /** Override detected platform (`'linux'` or `'darwin'`). */
  readonly platform?: NodeJS.Platform;
  /** Request timeout in milliseconds (default 15000). */
  readonly timeoutMs?: number;
}

/** Options for `readNodeApps`. */
export interface ReadNodeAppsOptions extends NodeAppsFilter, NodeFacadeTransportOptions {}

/** Options for `readLocalNodeApps` (always targets the local node). */
export type ReadLocalNodeAppsOptions = Omit<
  ReadNodeAppsOptions,
  'node' | 'wireClient' | 'wireSocketPath'
>;

/** Input options for `readNodeTargetLogs`. */
export interface ReadNodeTargetLogsInput
  extends Omit<NodeTargetLogsClientInput, 'transport'>,
    NodeFacadeTransportOptions {}

/** Input options for `readLocalTargetLogs` (always targets the local node). */
export type ReadLocalTargetLogsInput = Omit<
  ReadNodeTargetLogsInput,
  'node' | 'wireClient' | 'wireSocketPath'
>;

const DEFAULT_FACADE_TIMEOUT_MS = 15_000;

async function resolveDefaultWireSocketPath(explicit?: string): Promise<string> {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const fromEnv = Bun.env.STITCHWIRE_SOCKET?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  try {
    const profileFile = await resolveHostAppsProfileFile({});
    const profile = await readHostAppsProfile({ profileFile });
    const configured = wireAgentSocketOf(profile);
    if (configured !== undefined && configured.length > 0) return configured;
  } catch {
    // tolerates: missing or unreadable node apps profile falls back to StitchWire default socket path.
  }
  return defaultWireSocketPath();
}

async function withWireReadClient<Result>(
  options: {
    readonly node: string;
    readonly wireClient?: FacadeWireClient;
    readonly wireSocketPath?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
  run: (client: NodeReadOnlyClient) => Promise<Result>,
  onWireUnavailable: (reason: 'wire-unavailable' | 'cancelled', detail: string) => Result,
): Promise<Result> {
  if (options.signal?.aborted) {
    return onWireUnavailable('cancelled', 'request aborted before StitchWire connection');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_FACADE_TIMEOUT_MS;
  let ownedClient: (WireClient & { close(): void }) | null = null;
  let activeWire: FacadeWireClient;
  try {
    if (options.wireClient !== undefined) {
      activeWire = options.wireClient;
    } else {
      const socketPath = await resolveDefaultWireSocketPath(options.wireSocketPath);
      ownedClient = await createFittingWireClient(
        {
          socketPath,
          timeoutMs,
          openTimeoutMs: Math.min(timeoutMs, 5_000),
        },
        'node-read-facade',
        createWireClient,
      );
      activeWire = ownedClient;
    }
  } catch (error) {
    if (options.signal?.aborted) {
      return onWireUnavailable(
        'cancelled',
        'request aborted during StitchWire connection',
      );
    }
    return onWireUnavailable(
      'wire-unavailable',
      error instanceof Error ? error.message : String(error),
    );
  }

  try {
    const delivery = createNodeObservationWireDelivery({
      client: activeWire,
      target: options.node,
    });
    const readClient = createNodeReadOnlyClient({ delivery, timeoutMs });
    return await run(readClient);
  } finally {
    ownedClient?.close();
  }
}

function createLocalSocketClient(options: {
  readonly socketPath?: string;
  readonly timeoutMs?: number;
}): NodeReadOnlyClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FACADE_TIMEOUT_MS;
  const delivery = createLocalResidentNodeReadDelivery({
    ...(options.socketPath !== undefined ? { socketPath: options.socketPath } : {}),
    timeoutMs,
  });
  return createNodeReadOnlyClient({ delivery, timeoutMs });
}

/**
 * Read typed applications (`release`, `dev-stand`, and `quick-run`) from the local node
 * (Linux resident Unix socket or macOS `launchd`) or a remote node over StitchWire,
 * without spawning `devkit`, `systemctl`, `journalctl`, or `ssh`.
 */
export async function readNodeApps(
  options: ReadNodeAppsOptions = {},
): Promise<NodeAppsReadResult> {
  if (options.client !== undefined) {
    return readNodeAppsFromClient(options.client, {
      ...options,
      transport: 'client',
    });
  }
  if (options.node !== undefined) {
    return withWireReadClient(
      {
        node: options.node,
        ...(options.wireClient !== undefined ? { wireClient: options.wireClient } : {}),
        ...(options.wireSocketPath !== undefined
          ? { wireSocketPath: options.wireSocketPath }
          : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
      (client) =>
        readNodeAppsFromClient(client, {
          ...options,
          transport: 'wire',
        }),
      (reason, detail) => ({
        status: 'unavailable',
        transport: 'wire',
        reason,
        detail,
      }),
    );
  }
  const effectivePlatform = options.platform ?? process.platform;
  if (effectivePlatform === 'darwin' && options.socketPath === undefined) {
    return readLocalLaunchdNodeApps(options, options);
  }
  const client = createLocalSocketClient(options);
  return readNodeAppsFromClient(client, {
    ...options,
    transport: 'local-socket',
  });
}

/** Read typed applications from the local node (Linux Unix socket or macOS `launchd`). */
export async function readLocalNodeApps(
  options: ReadLocalNodeAppsOptions = {},
): Promise<NodeAppsReadResult> {
  return readNodeApps(options);
}

/**
 * Read structured, syslog-header-free logs for one target (`release`, `dev-stand`, or
 * `quick-run`) from the local node (Linux resident Unix socket or macOS `launchd`) or a
 * remote node over StitchWire, supporting `since` windows and literal `match` filtering.
 */
export async function readNodeTargetLogs(
  input: ReadNodeTargetLogsInput,
): Promise<NodeTargetLogsReadResult> {
  if (input.client !== undefined) {
    return readNodeTargetLogsFromClient(input.client, {
      ...input,
      transport: 'client',
    });
  }
  if (input.node !== undefined) {
    return withWireReadClient(
      {
        node: input.node,
        ...(input.wireClient !== undefined ? { wireClient: input.wireClient } : {}),
        ...(input.wireSocketPath !== undefined
          ? { wireSocketPath: input.wireSocketPath }
          : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
      (client) =>
        readNodeTargetLogsFromClient(client, {
          ...input,
          transport: 'wire',
        }),
      (reason, detail) => ({
        status: 'unavailable',
        transport: 'wire',
        reason,
        detail,
      }),
    );
  }
  const effectivePlatform = input.platform ?? process.platform;
  if (effectivePlatform === 'darwin' && input.socketPath === undefined) {
    return readLocalLaunchdTargetLogs(input, input);
  }
  const client = createLocalSocketClient(input);
  return readNodeTargetLogsFromClient(client, {
    ...input,
    transport: 'local-socket',
  });
}

/** Read structured target logs from the local node (Linux Unix socket or macOS `launchd`). */
export async function readLocalTargetLogs(
  input: ReadLocalTargetLogsInput,
): Promise<NodeTargetLogsReadResult> {
  return readNodeTargetLogs(input);
}
