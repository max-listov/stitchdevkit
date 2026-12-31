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
import {
  type AppsReleaseEntry,
  linkPreviousVersions,
  type WatchLocalReleases,
} from './console-releases.ts';
import type { AppsNodeActivity } from './console-telemetry.ts';

interface AppsBackgroundDeps {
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
  readonly watchLocalReleases?: WatchLocalReleases;
}

const PEER_SNAPSHOT_INTERVAL_MS = 5_000;
const LOCAL_DOMAINS_INTERVAL_MS = 15_000;
const RELEASES_INTERVAL_MS = 30_000;
/** A read that is late, or has nothing to read yet, is not asked for again at once. */
const LEAST_PAUSE_MS = 1_000;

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
  if (
    !deps.initialOverlay &&
    !deps.initialNode &&
    config.defaultMode === 'overlay' &&
    model.peerAliases.length > 0
  ) {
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
  let hasOwnReleases = false;
  let stopFollowing: (() => void) | undefined;
  let initialized = false;
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined;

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

  /** The peers whose state is on the screen. */
  const shownPeers = (): readonly string[] => {
    if (!deps.peerFetcher) return [];
    if (model.view === 'nodes') return model.peerAliases;
    if (model.nodeMode === 'overlay')
      return model.peerAliases.filter((alias) => model.overlayEnabledPeers.has(alias));
    return model.activeNodeAlias === 'local' ? [] : [model.activeNodeAlias];
  };

  const pollRelevantPeers = (force = false) => {
    if (isDone()) return;
    for (const alias of shownPeers()) pollPeerSnapshot(alias, force);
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

  /** The releases of this machine: read when they change, never by the clock. */
  const readOwnReleases = async (): Promise<void> => {
    if (isDone() || !deps.readLocalReleases) return;
    const localId =
      model.snapshot?.node?.nodeId ?? model.nodes.get('local')?.nodeId ?? 'local';
    try {
      const entries = await deps.readLocalReleases(localId);
      if (isDone() || abort.signal.aborted) return;
      hasOwnReleases = true;
      const localState = model.nodes.get('local');
      if (localState) {
        model.nodes.set('local', {
          ...localState,
          nodeId: localId,
          releaseEntries: entries,
          lastReleasesAt: Date.now(),
        });
      }
      mergeAllNodeReleases(model);
      onChange();
    } catch {
      // tolerates: local release journal read failure preserves any prior entries.
    }
  };

  const followOwnReleases = async (): Promise<void> => {
    try {
      const close = await deps.watchLocalReleases?.(() => void readOwnReleases());
      if (isDone() || abort.signal.aborted) close?.();
      else stopFollowing = close;
    } catch {
      // tolerates: a history this account cannot watch is read when the console opens it.
    }
    await readOwnReleases();
  };

  /** Another machine is asked by the clock: the console holds no subscription to what it tells. */
  const pollPeerReleases = (force = false) => {
    const fetcher = deps.peerFetcher;
    if (isDone() || releasesBusy || !fetcher) return;
    if (!force && Date.now() - lastReleasesAt < RELEASES_INTERVAL_MS) return;
    releasesBusy = true;
    lastReleasesAt = Date.now();
    const tasks = model.peerAliases.map(async (alias) => {
      const state = ensurePeerEntry(alias);
      const nodeId = state.snapshot?.node?.nodeId ?? state.nodeId;
      try {
        const entries = await fetcher.fetchReleases(alias, nodeId, {
          signal: abort.signal,
        });
        if (isDone() || abort.signal.aborted) return;
        const latest = model.nodes.get(alias) ?? state;
        model.nodes.set(alias, {
          ...latest,
          releaseEntries: entries,
          lastReleasesAt: Date.now(),
        });
      } catch {
        // tolerates: unreachable remote peer release poll leaves local & other peer releases intact.
      }
    });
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

  /**
   * One timer until the first thing on the screen that is due. The processes of another machine, the ports and the
   * nginx of this one are facts of their systems, which tell nobody when they change; what is not shown is not asked.
   */
  const wakeWhenDue = (): void => {
    clearTimeout(backgroundTimer);
    if (isDone() || !initialized) return;
    const due = [
      ...shownPeers().map(
        (alias) => (peerSnapshotStamp.get(alias) ?? 0) + PEER_SNAPSHOT_INTERVAL_MS,
      ),
      ...(deps.readLocalDomains ? [lastDomainsAt + LOCAL_DOMAINS_INTERVAL_MS] : []),
      ...(deps.peerFetcher ? [lastReleasesAt + RELEASES_INTERVAL_MS] : []),
    ];
    if (due.length === 0) return;
    const left = Math.min(...due) - Date.now();
    backgroundTimer = setTimeout(
      () => {
        pollRelevantPeers();
        pollLocalDomains();
        pollPeerReleases();
        wakeWhenDue();
      },
      Math.max(LEAST_PAUSE_MS, left),
    );
  };

  const start = () => {
    if (initialized || isDone()) return;
    initialized = true;
    if (deps.initialOverlay) {
      model.nodeMode = 'overlay';
    } else if (deps.initialNode) {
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
          pollPeerReleases(true);
        })
        // tolerates: peer discovery or config load failure leaves local console operational.
        .catch(() => undefined);
    }
    void followOwnReleases();
    wakeWhenDue();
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
    clearTimeout(backgroundTimer);
    stopFollowing?.();
    abort.abort();
  };

  return {
    start,
    stop,
    onLocalInventoryUpdated: () => {
      pollLocalDomains(lastDomainsAt === 0);
      if (!hasOwnReleases) void readOwnReleases();
    },
    onNodeChanged: () => {
      pollRelevantPeers(true);
      wakeWhenDue();
    },
    onReleasesOpened: () => {
      void readOwnReleases();
      pollPeerReleases(true);
    },
    saveConfig,
  };
}
