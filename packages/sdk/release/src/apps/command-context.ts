import type { HostAppRow } from '../host-apps/contract.ts';
import type { HostAppsReadOptions } from '../host-apps/read-options.ts';
import type { AppsUnitController } from './console-control.ts';
import type { AppsPeerFetcher } from './console-nodes.ts';
import type { AppsReleaseEntry } from './console-releases.ts';
import type { AppsHostMetrics, AppsNodeActivity } from './console-telemetry.ts';
import type { AppsOperator } from './resident-authority.ts';
export interface AppsCommandContext {
  args: string[];
  interactive: boolean;
  write: (text: string) => void;
  operator: () => Promise<AppsOperator>;
  columns?: () => number;
  rows?: () => number;
  readKey?: () => string | null;
  refreshMs?: number;
  maxRefreshes?: number;
  readHostMetrics?: () => Promise<AppsHostMetrics | undefined>;
  readNodeActivity?: (
    options?: HostAppsReadOptions,
  ) => Promise<AppsNodeActivity | undefined>;
  controlUnits?: AppsUnitController;
  initialNode?: string;
  initialOverlay?: boolean;
  configPath?: string;
  policyDir?: string;
  peerFetcher?: AppsPeerFetcher;
  readLocalDomains?: (
    rows: readonly HostAppRow[],
    activity?: AppsNodeActivity,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  readLocalReleases?: (localNodeId: string) => Promise<readonly AppsReleaseEntry[]>;
}
