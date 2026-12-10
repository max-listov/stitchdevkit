import type { inspectRouteLogWriters } from '../node/route/route-log-writer.ts';
import type { LogFile, ResetFileResult } from './baseline-contract.ts';
import type { LogInventoryInput } from './log-files.ts';

export interface ResetHost extends LogInventoryInput {
  /** Who holds the project's log files open; the node's own inspector by default. */
  inspectWriters?: typeof inspectRouteLogWriters;
  now?: () => Date;
}

/** What a reset did to the files, and the facts its post-checks compare against. */
export interface AppliedReset {
  files: LogFile[];
  results: ResetFileResult[];
}
