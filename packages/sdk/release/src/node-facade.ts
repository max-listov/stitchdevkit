/** High-level typed SDK facade for reading local (Linux socket / macOS launchd) and StitchWire node apps and logs without spawning CLI. */
export {
  type NodeFacadeTransportOptions,
  type ReadLocalNodeAppsOptions,
  type ReadLocalTargetLogsInput,
  type ReadNodeAppsOptions,
  type ReadNodeTargetLogsInput,
  readLocalNodeApps,
  readLocalTargetLogs,
  readNodeApps,
  readNodeTargetLogs,
} from './node/facade.ts';
export {
  type NodeAppSummary,
  NodeAppSummarySchema,
  type NodeAppsFilter,
  type NodeAppsReadFailureReason,
  type NodeAppsReadResult,
  type NodeAppsTransport,
  type NodeTargetLogRecord,
  NodeTargetLogRecordSchema,
  type NodeTargetLogsClientInput,
  type NodeTargetLogsReadFailureReason,
  type NodeTargetLogsReadResult,
  readNodeAppsFromClient,
  readNodeTargetLogsFromClient,
} from './node/read/apps-logs-facade.ts';
