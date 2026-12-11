import { commandText, runFiniteCommand } from '../../../src/command.ts';
import type { HostAppRow, HostAppsSnapshot } from '../host-apps/contract.ts';
import { HostAppsSnapshotOfAnyNodeSchema } from '../host-apps/snapshot-v2.ts';
import { NodeReleaseRunsReadResultSchema } from '../node/release/runs-read-cli.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import { APPS_NODE_ALIAS_PATTERN } from './console-config.ts';
import { type AppsReleaseEntry, normalizeNodeReleaseRun } from './console-releases.ts';

export interface AppsRowOrigin {
  readonly nodeAlias: string;
  readonly nodeId: string;
  readonly isRemote: boolean;
  readonly environment: string;
  readonly projectId: string;
}

export interface AppsNodeState {
  readonly alias: string;
  readonly nodeId: string;
  readonly isLocal: boolean;
  status: 'ok' | 'loading' | 'unreachable';
  detail?: string;
  snapshot?: HostAppsSnapshot;
  lastFetchedAt?: string;
  releaseEntries: readonly AppsReleaseEntry[];
  lastReleasesAt?: number;
}

export interface AppsPeerFetcher {
  readonly fetchSnapshot: (
    alias: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<HostAppsSnapshot>;
  readonly fetchReleases: (
    alias: string,
    nodeId: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<readonly AppsReleaseEntry[]>;
}

const REMOTE_APPS_LIST_COMMAND =
  'if [ -x /usr/local/bin/apps ]; then /usr/local/bin/apps list --json; else /usr/local/bin/devkit apps list --json; fi';

const REMOTE_RELEASES_COMMAND =
  'if command -v node-release-runs-read >/dev/null 2>&1; then node-release-runs-read --format json --pages 3; elif [ -x /usr/local/bin/node-release-runs-read ]; then /usr/local/bin/node-release-runs-read --format json --pages 3; fi';

function assertSafePeerAlias(alias: string): void {
  if (!APPS_NODE_ALIAS_PATTERN.test(alias)) {
    throw new Error(`Invalid remote node alias: ${alias}`);
  }
}

const SUPPORTED_METRIC_SOURCES = new Set(['systemd-cgroup', 'launchd-ps', 'none']);

function normalizeLegacyRemoteMetricEvidence(evidence: unknown): unknown {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    return evidence;
  }
  const normalizedEntries: Array<readonly [string, unknown]> = [];
  for (const [metric, entry] of Object.entries(evidence)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      normalizedEntries.push([metric, entry]);
      continue;
    }
    const fixedFields: Array<readonly [string, unknown]> = [];
    for (const [key, value] of Object.entries(entry)) {
      fixedFields.push(
        key === 'source' &&
          typeof value === 'string' &&
          !SUPPORTED_METRIC_SOURCES.has(value)
          ? [key, 'none']
          : [key, value],
      );
    }
    normalizedEntries.push([metric, Object.fromEntries(fixedFields)]);
  }
  return Object.fromEntries(normalizedEntries);
}

function hasNonSystemdField(value: unknown, field: 'kind' | 'runtimeMode'): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === field) return entry !== 'systemd';
  }
  return false;
}

function normalizeLegacyRemoteRow(row: unknown): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const entries: Array<readonly [string, unknown]> = [];
  for (const [key, value] of Object.entries(row)) {
    if (key === 'observation') continue;
    if (key === 'instance' && hasNonSystemdField(value, 'kind')) continue;
    if (key === 'application' && hasNonSystemdField(value, 'runtimeMode')) continue;
    if (key === 'metricEvidence') {
      entries.push([key, normalizeLegacyRemoteMetricEvidence(value)]);
      continue;
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/**
 * Parse a remote peer `apps list --json` payload (`v3` or `v2`), gracefully lifting
 * legacy pre-0.310 non-systemd read-only row metadata (unknown instance / metric source / observation).
 */
export function parseRemoteAppsSnapshot(raw: unknown): HostAppsSnapshot {
  const direct = HostAppsSnapshotOfAnyNodeSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'rows' in raw) {
    const rawRows = raw.rows;
    if (Array.isArray(rawRows)) {
      return HostAppsSnapshotOfAnyNodeSchema.parse({
        ...raw,
        rows: rawRows.map(normalizeLegacyRemoteRow),
      });
    }
  }
  return HostAppsSnapshotOfAnyNodeSchema.parse(raw);
}

/** Create a read-only multiplexed SSH fetcher for remote DevKit peer nodes. */
export function createSshPeerFetcher(): AppsPeerFetcher {
  const runSsh = async (
    alias: string,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => {
    assertSafePeerAlias(alias);
    const remote = await targetSsh({
      ssh: 'ssh',
      target: { sshHost: alias },
      remote: command,
      headless: { connectTimeoutSeconds: 5 },
    });
    return runFiniteCommand({
      argv: [remote.command, ...remote.args],
      environment: 'ambient',
      descendants: remote.descendants,
      output: { capture: { maxBytes: 4 * 1024 * 1024 } },
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
  };

  return {
    async fetchSnapshot(alias, options) {
      const outcome = await runSsh(
        alias,
        REMOTE_APPS_LIST_COMMAND,
        12_000,
        options?.signal,
      );
      if (outcome.exitCode !== 0) {
        const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
        throw new Error(
          stderr ||
            `ssh ${alias} exited with ${outcome.exitCode ?? outcome.signal ?? 'error'}`,
        );
      }
      const stdout = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
      return parseRemoteAppsSnapshot(JSON.parse(stdout));
    },
    async fetchReleases(alias, nodeId, options) {
      const outcome = await runSsh(
        alias,
        REMOTE_RELEASES_COMMAND,
        15_000,
        options?.signal,
      );
      if (outcome.exitCode !== 0) return [];
      const stdout = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
      if (!stdout) return [];
      const parsed = NodeReleaseRunsReadResultSchema.safeParse(JSON.parse(stdout));
      if (!parsed.success) return [];
      return parsed.data.runs.map((run) => normalizeNodeReleaseRun(run, nodeId));
    },
  };
}

/** Composite row key for overlay mode keyed by unique node alias so selectors never collide. */
export function overlayRowKey(nodeAlias: string, selector: string): string {
  return `${nodeAlias}\0${selector}`;
}

export interface LocatedAppsRow {
  readonly key: string;
  readonly row: HostAppRow;
  readonly origin?: AppsRowOrigin;
}

/** Compose the active list of rows + origins for single-node (local or remote) or merged overlay mode. */
export function composeLocatedAppsRows(input: {
  readonly nodeMode: 'single' | 'overlay';
  readonly activeNodeAlias: string;
  readonly localSnapshot: HostAppsSnapshot | undefined;
  readonly nodes: ReadonlyMap<string, AppsNodeState>;
  readonly peerAliases: readonly string[];
  readonly overlayEnabledPeers: ReadonlySet<string>;
}): LocatedAppsRow[] {
  const {
    nodeMode,
    activeNodeAlias,
    localSnapshot,
    nodes,
    peerAliases,
    overlayEnabledPeers,
  } = input;
  if (nodeMode === 'single') {
    if (activeNodeAlias === 'local') {
      return (localSnapshot?.rows ?? []).map((row) => ({ key: row.selector, row }));
    }
    const peer = nodes.get(activeNodeAlias);
    const peerSnapshot = peer?.snapshot;
    if (!peer || !peerSnapshot) return [];
    const nodeId = peerSnapshot.node?.nodeId ?? peer.nodeId;
    return peerSnapshot.rows.map((row) => ({
      key: row.selector,
      row,
      origin: {
        nodeAlias: peer.alias,
        nodeId,
        isRemote: true,
        environment: row.identity.environment,
        projectId: row.identity.projectId,
      },
    }));
  }

  const located: LocatedAppsRow[] = [];
  const localNodeId = localSnapshot?.node?.nodeId ?? null;
  if (localSnapshot) {
    const resolvedLocalNodeId = localNodeId ?? nodes.get('local')?.nodeId ?? 'local';
    for (const row of localSnapshot.rows) {
      located.push({
        key: overlayRowKey('local', row.selector),
        row,
        origin: {
          nodeAlias: 'local',
          nodeId: resolvedLocalNodeId,
          isRemote: false,
          environment: row.identity.environment,
          projectId: row.identity.projectId,
        },
      });
    }
  }
  for (const alias of peerAliases) {
    if (!overlayEnabledPeers.has(alias)) continue;
    const peer = nodes.get(alias);
    const peerSnapshot = peer?.snapshot;
    if (!peer || !peerSnapshot) continue;
    const peerNodeId = peerSnapshot.node?.nodeId ?? null;
    if (localNodeId !== null && peerNodeId === localNodeId) continue;
    const nodeId = peerNodeId ?? peer.nodeId;
    for (const row of peerSnapshot.rows) {
      located.push({
        key: overlayRowKey(peer.alias, row.selector),
        row,
        origin: {
          nodeAlias: peer.alias,
          nodeId,
          isRemote: true,
          environment: row.identity.environment,
          projectId: row.identity.projectId,
        },
      });
    }
  }
  return located;
}
