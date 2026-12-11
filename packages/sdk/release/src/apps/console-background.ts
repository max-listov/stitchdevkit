import type { HostAppRow } from '../host-apps/contract.ts';
import {
  type AppsConsoleConfig,
  discoverPeerNodes,
  readAppsConsoleConfig,
  writeAppsConsoleConfig,
} from './console-config.ts';
import {
  type AppsConsoleModel,
  reconcileAppsCollection,
  reconcileReleasesCollection,
} from './console-model.ts';
import type { AppsNodeState, AppsPeerFetcher } from './console-nodes.ts';
import { type AppsReleaseEntry, linkPreviousVersions } from './console-releases.ts';
import type { AppsNodeActivity } from './console-telemetry.ts';

export interface AppsBackgroundDeps {
  readonly initialNode?: string;
  readonly initialOverlay?: boolean;
  readonly configPath?: string;
  readonly policyDir?: string;
  readonly peerFetcher?: AppsPeerFetcher;
  readonly readLocalDomains?: (
    rows: readonly HostAppRow[],
    activity?: AppsNodeActivity,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  readonly readLocalReleases?: (
    localNodeId: string,
  ) => Promise<readonly AppsReleaseEntry[]>;
}

const PEER_SNAPSHOT_INTERVAL_MS = 5_000;
const LOCAL_DOMAINS_INTERVAL_MS = 15_000;
const RELEASES_INTERVAL_MS = 30_000;

function mergeAllNodeReleases(model: AppsConsoleModel): void {
  const all: AppsReleaseEntry[] = [];
  for (const state of model.nodes.values()) {
    all.push(...state.releaseEntries);
  }
  model.releases = linkPreviousVersions(all);
  reconcileReleasesCollection(model);
}

function applyTopologyConfig(
  model: AppsConsoleModel,
  config: AppsConsoleConfig,
  discovered: {
    readonly nodes: readonly string[];
    readonly projectNodes: ReadonlyMap<string, readonly string[]>;
  },
  deps: AppsBackgroundDeps,
): void {
  const allPeers = new Set<string>([
    ...discovered.nodes,
    ...config.extraNodes,
    ...(deps.initialNode && deps.initialNode !== 'local' ? [deps.initialNode] : []),
  ]);
  model.peerAliases = [...allPeers].sort();
  model.extraNodes = [...config.extraNodes];
  model.projectPeerMap = discovered.projectNodes;
  for (const alias of model.peerAliases) {
    if (!model.nodes.has(alias)) {
      model.nodes.set(alias, {
        alias,
        nodeId: alias,
        isLocal: false,
        status: 'loading',
        releaseEntries: [],
      });
    }
  }
  model.overlayEnabledPeers = new Set<string>(
    config.overlayNodes.length > 0
      ? config.overlayNodes.filter((alias) => allPeers.has(alias))
      : model.peerAliases,
  );
  if (deps.initialOverlay) {
    model.nodeMode = 'overlay';
  } else if (deps.initialNode && deps.initialNode !== 'local') {
    model.nodeMode = 'single';
    model.activeNodeAlias = deps.initialNode;
  } else if (config.defaultMode === 'overlay' && model.peerAliases.length > 0) {
    model.nodeMode = 'overlay';
  }
  reconcileAppsCollection(model);
}

/**
 * Create non-blocking background orchestrators for peer discovery, config persistence,
 * remote node snapshots, local nginx domain matching, and release history polling.
 */
export function createAppsBackgroundController(input: {
  readonly model: AppsConsoleModel;
  readonly deps: AppsBackgroundDeps;
  readonly isDone: () => boolean;
  readonly onChange: () => void;
}) {
  const { model, deps, isDone, onChange } = input;
  const abort = new AbortController();
  const inFlightPeers = new Set<string>();
  const peerSnapshotStamp = new Map<string, number>();
  let domainsBusy = false;
  let lastDomainsAt = 0;
  let releasesBusy = false;
  let lastReleasesAt = 0;
  let initialized = false;
  let backgroundTimer: ReturnType<typeof setInterval> | undefined;

  const ensurePeerEntry = (alias: string): AppsNodeState => {
    const existing = model.nodes.get(alias);
    if (existing) return existing;
    const created: AppsNodeState = {
      alias,
      nodeId: alias,
      isLocal: false,
      status: 'loading',
      releaseEntries: [],
    };
    model.nodes.set(alias, created);
    return created;
  };

  const pollPeerSnapshot = (alias: string, force = false) => {
    if (isDone() || !deps.peerFetcher || inFlightPeers.has(alias)) return;
    const last = peerSnapshotStamp.get(alias) ?? 0;
    if (!force && Date.now() - last < PEER_SNAPSHOT_INTERVAL_MS) return;
    inFlightPeers.add(alias);
    peerSnapshotStamp.set(alias, Date.now());
    const state = ensurePeerEntry(alias);
    void deps.peerFetcher
      .fetchSnapshot(alias, { signal: abort.signal })
      .then(
        (snapshot) => {
          if (isDone() || abort.signal.aborted) return;
          const latest = model.nodes.get(alias) ?? state;
          model.nodes.set(alias, {
            ...latest,
            nodeId: snapshot.node?.nodeId ?? latest.nodeId,
            status: 'ok',
            snapshot,
            lastFetchedAt: snapshot.capturedAt,
          });
          reconcileAppsCollection(model);
          onChange();
        },
        (caught) => {
          if (isDone() || abort.signal.aborted) return;
          const latest = model.nodes.get(alias) ?? state;
          const detail = (caught instanceof Error ? caught.message : String(caught))
            .replace(/\s+/g, ' ')
            .trim();
          model.nodes.set(alias, {
            ...latest,
            status: 'unreachable',
            detail: detail.slice(0, 120),
          });
          onChange();
        },
      )
      .finally(() => {
        inFlightPeers.delete(alias);
      });
  };

  const pollRelevantPeers = (force = false) => {
    if (isDone() || !deps.peerFetcher) return;
    if (model.view === 'nodes') {
      for (const alias of model.peerAliases) pollPeerSnapshot(alias, force);
      return;
    }
    if (model.nodeMode === 'overlay') {
      for (const alias of model.peerAliases) {
        if (model.overlayEnabledPeers.has(alias)) pollPeerSnapshot(alias, force);
      }
      return;
    }
    if (model.activeNodeAlias !== 'local') {
      pollPeerSnapshot(model.activeNodeAlias, force);
    }
  };

  const pollLocalDomains = (force = false) => {
    if (isDone() || !deps.readLocalDomains || domainsBusy) return;
    const rows = model.snapshot?.rows;
    if (!rows || rows.length === 0) return;
    if (!force && Date.now() - lastDomainsAt < LOCAL_DOMAINS_INTERVAL_MS) return;
    domainsBusy = true;
    lastDomainsAt = Date.now();
    void deps
      .readLocalDomains(rows, model.nodeActivity)
      .then((domains) => {
        if (isDone() || abort.signal.aborted) return;
        model.resolvedDomains = domains;
        onChange();
      })
      // tolerates: local nginx/port domain resolution failure leaves snapshot routes intact.
      .catch(() => undefined)
      .finally(() => {
        domainsBusy = false;
      });
  };

  const pollReleases = (force = false) => {
    if (isDone() || releasesBusy) return;
    if (!deps.readLocalReleases && !deps.peerFetcher) return;
    if (!force && Date.now() - lastReleasesAt < RELEASES_INTERVAL_MS) return;
    releasesBusy = true;
    lastReleasesAt = Date.now();

    const localId =
      model.snapshot?.node?.nodeId ?? model.nodes.get('local')?.nodeId ?? 'local';
    const tasks: Array<Promise<void>> = [];

    if (deps.readLocalReleases) {
      tasks.push(
        deps
          .readLocalReleases(localId)
          .then((entries) => {
            if (isDone() || abort.signal.aborted) return;
            const localState = model.nodes.get('local');
            if (localState) {
              model.nodes.set('local', {
                ...localState,
                nodeId: localId,
                releaseEntries: entries,
                lastReleasesAt: Date.now(),
              });
            }
          })
          // tolerates: local release journal read failure preserves any prior entries.
          .catch(() => undefined),
      );
    }

    if (deps.peerFetcher) {
      const fetcher = deps.peerFetcher;
      for (const alias of model.peerAliases) {
        const state = ensurePeerEntry(alias);
        const nodeId = state.snapshot?.node?.nodeId ?? state.nodeId;
        tasks.push(
          fetcher
            .fetchReleases(alias, nodeId, { signal: abort.signal })
            .then((entries) => {
              if (isDone() || abort.signal.aborted) return;
              const latest = model.nodes.get(alias) ?? state;
              model.nodes.set(alias, {
                ...latest,
                releaseEntries: entries,
                lastReleasesAt: Date.now(),
              });
            })
            // tolerates: unreachable remote peer release poll leaves local & other peer releases intact.
            .catch(() => undefined),
        );
      }
    }

    void Promise.all(tasks)
      .then(() => {
        if (isDone() || abort.signal.aborted) return;
        mergeAllNodeReleases(model);
        onChange();
      })
      .finally(() => {
        releasesBusy = false;
      });
  };

  const start = () => {
    if (initialized || isDone()) return;
    initialized = true;
    if (deps.initialOverlay) {
      model.nodeMode = 'overlay';
    } else if (deps.initialNode && deps.initialNode !== 'local') {
      model.nodeMode = 'single';
      model.activeNodeAlias = deps.initialNode;
    }
    const needsDiscovery = Boolean(
      deps.peerFetcher ||
        deps.configPath ||
        deps.policyDir ||
        deps.initialNode ||
        deps.initialOverlay,
    );
    if (needsDiscovery) {
      void Promise.all([
        readAppsConsoleConfig(deps.configPath),
        discoverPeerNodes(deps.policyDir),
      ])
        .then(([config, discovered]) => {
          if (isDone() || abort.signal.aborted) return;
          applyTopologyConfig(model, config, discovered, deps);
          onChange();
          pollRelevantPeers(true);
          pollReleases(true);
        })
        // tolerates: peer discovery or config load failure leaves local console operational.
        .catch(() => undefined);
    } else if (deps.readLocalReleases) {
      pollReleases(true);
    }

    if (deps.peerFetcher || deps.readLocalDomains || deps.readLocalReleases) {
      backgroundTimer = setInterval(() => {
        if (isDone()) return;
        pollRelevantPeers(false);
        pollLocalDomains(false);
        pollReleases(false);
      }, 2_500);
    }
  };

  const saveConfig = () => {
    const config: AppsConsoleConfig = {
      schema: 'apps-console-config/v1',
      defaultMode: model.nodeMode === 'overlay' ? 'overlay' : 'local',
      extraNodes: [...model.extraNodes],
      overlayNodes: [...model.overlayEnabledPeers].sort(),
    };
    void writeAppsConsoleConfig(config, deps.configPath).then(
      () => {
        if (isDone()) return;
        model.message =
          config.defaultMode === 'overlay'
            ? `Saved default: overlay (${config.overlayNodes.length} peer(s))`
            : 'Saved default: local single-node view';
        onChange();
      },
      (caught) => {
        if (isDone()) return;
        const detail = caught instanceof Error ? caught.message : String(caught);
        model.message = `Failed to save config · ${detail}`;
        onChange();
      },
    );
  };

  const stop = () => {
    clearInterval(backgroundTimer);
    abort.abort();
  };

  return {
    start,
    stop,
    onLocalInventoryUpdated: () => {
      pollLocalDomains(lastDomainsAt === 0);
      if (lastReleasesAt === 0 && deps.readLocalReleases) pollReleases(true);
    },
    onNodeChanged: () => {
      pollRelevantPeers(true);
    },
    onReleasesOpened: () => {
      pollReleases(true);
    },
    saveConfig,
  };
}
