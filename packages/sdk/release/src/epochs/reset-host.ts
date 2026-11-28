import type { inspectRouteLogWriters } from '../node/route/route-log-writer.ts';
import type { LogFile, ResetFileResult } from './baseline-contract.ts';
import type { LogInventoryInput } from './log-files.ts';

export interface ResetHost extends LogInventoryInput {
  /** Who holds the project's log files open; the node's own inspector by default. */
  inspectWriters?: typeof inspectRouteLogWriters;
  now?: () => Date;
}

/** One PM2 process as it was before the reset: its identity, not just its restart count. */
export interface ProcessBefore {
  pmId: number;
  pid: number | null;
  pmUptime: number;
  restarts: number;
  status: string;
}

/** What a reset did to the files, and the facts its post-checks compare against. */
export interface AppliedReset {
  files: LogFile[];
  results: ResetFileResult[];
  /** By process name: one entry per PM2 target of the manifest, each proven present before any file changed. */
  processesBefore: Map<string, ProcessBefore>;
}
