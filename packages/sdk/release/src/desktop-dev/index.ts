/**
 * `stitchdevkit/release/desktop-dev`: consumer-agnostic development supervisor primitive for
 * desktop applications (process-group owner with zombie-safe ownership proof, Vite dev-server
 * supervision with stale-module detection, thin macOS `.app` bundle runner with atomic swap and
 * rollback, file-sealed restart gate, readiness with pre-restart PID exclusion and Cargo lock
 * detection, and PM2/launchd lifecycle control).
 */

export { errnoCodeOf, processAlive } from '../../../src/os-errno.ts';

export {
  type AppProcess,
  bundleOfExecutable,
  type ListAppProcessesOptions,
  listAppProcessesByBundleId,
  listProcessTable,
  type ProcessTableEntry,
  parseProcessTable,
} from './app-process.ts';
export {
  type AppSurvivorPorts,
  type AppSurvivorReport,
  type SettleSurvivingAppsOptions,
  settleSurvivingBundleApps,
} from './app-survivor.ts';
export {
  type BundleRunnerPorts,
  type RunDesktopDevBundleOptions,
  type RunDesktopDevBundleResult,
  runDesktopDevBundle,
} from './bundle-runner.ts';
export type { BundleRunnerWatcherHandle } from './bundle-runner-lifecycle.ts';
export {
  type BundleStageToolPorts,
  copyFileWithCloneFallback,
  defaultBundleStageToolPorts,
  stageBundleBuild,
} from './bundle-stage.ts';
export {
  type BundleSwapPorts,
  type BundleSwapResult,
  swapAppBundle,
} from './bundle-swap.ts';
export {
  type DesktopDevExtraBinary,
  DesktopDevExtraBinarySchema,
  type DesktopDevLaunchdManager,
  DesktopDevLaunchdManagerSchema,
  type DesktopDevManager,
  DesktopDevManagerSchema,
  type DesktopDevOtherVariant,
  DesktopDevOtherVariantSchema,
  type DesktopDevPm2Manager,
  DesktopDevPm2ManagerSchema,
  type DesktopDevRestartGateDeclaration,
  type DesktopDevStack,
  type DesktopDevStackData,
  DesktopDevStackDataSchema,
  type DesktopDevStackInput,
  defineDesktopDevStack,
  type OwnerCommandMatcher,
} from './contract.ts';
export {
  createDesktopDevControl,
  type DesktopDevActionOptions,
  type DesktopDevControl,
  type DesktopDevControlOptions,
  type DesktopDevControlPorts,
  type DesktopDevRestartResult,
  type DesktopDevStatus,
  type DesktopDevStopResult,
  type DesktopDevUpResult,
  formatDesktopDevStatus,
  formatDevServerProbe,
} from './control.ts';
export {
  DesktopDevError,
  type DesktopDevErrorCode,
  isDesktopDevError,
} from './errors.ts';
export {
  createDevEventJournal,
  type DevEventJournal,
  type DevEventJournalOptions,
  type DevFact,
  type DevFactEvent,
  DevFactEventSchema,
  readDevFacts,
} from './events.ts';
export {
  DEFAULT_LEADER_POLL_MS,
  type LeaderExitOptions,
  type LeaderExitWatcher,
  type LeaderProcessLike,
  onDesktopDevLeaderExit,
  type ProcessGoneOptions,
  processGone,
} from './leader.ts';
export {
  checkLockfileChanged,
  type LockfileState,
  type LockfileWatcher,
  type LockfileWatchOptions,
  readLockfileState,
  watchLockfiles,
} from './lockfile-watch.ts';
export {
  type DrainLogFifoOptions,
  type LogFifoHandle,
  type LogFifoWriter,
  type OpenLogFifoOptions,
  openLogFifo,
  openLogFifoWriter,
  probeLogFifoReader,
} from './log-fifo.ts';
export {
  createLogFramer,
  DevLogWriter,
  type DevLogWriterOptions,
  type LogFramer,
} from './log-writer.ts';
export {
  createDesktopDevManagerDriver,
  createLaunchdManagerDriver,
  type DesktopDevManagerDriver,
  type LaunchctlCommandResult,
  type LaunchdDriverOptions,
  launchdServiceTarget,
  type ManagerStatus,
} from './manager.ts';
export {
  createPm2ManagerDriver,
  describePm2Entry,
  explainPm2Failure,
  type PersistPm2DumpOptions,
  type Pm2CommandRunner,
  type Pm2DumpRow,
  type Pm2Entry,
  Pm2EntrySchema,
  persistPm2Dump,
  planPm2OwnerRestart,
  pm2DumpDrifts,
  pm2DumpFilePath,
  type RestartPm2OwnerOptions,
  readPm2Entries,
  restartPm2Owner,
  runPm2Command,
} from './manager-pm2.ts';
export {
  type DesktopDevOwnerHandle,
  type DesktopDevOwnerOptions,
  startDesktopDevOwner,
} from './owner.ts';
export {
  type DiagnoseOwnerFailureOptions,
  diagnoseOwnerFailure,
  type OwnerFailureDiagnosis,
} from './owner-failure.ts';
export {
  DEV_GROUP_DRAIN_MS,
  type GroupRecord,
  GroupRecordSchema,
  groupGone,
  listNonZombieGroupMembers,
  matchesOwnerCommand,
  type ProcessGroupPorts,
  parseGroupRecord,
  parseLsofCwdByPid,
  parseNonZombieGroupMembers,
  type RetireDesktopDevGroupOptions,
  retireDesktopDevGroup,
} from './process-group.ts';
export {
  type BuildActivityStatus,
  DEFAULT_READINESS_LIMITS,
  type DesktopDevReadinessResult,
  type InspectBuildActivityOptions,
  inspectBuildActivity,
  isNativeBuildCommand,
  parseLsofPids,
  type ReadinessLimits,
  type ReadinessProbes,
  readDevOverlayUrl,
  readLogTail,
  type WaitForDesktopDevReadyOptions,
  waitForDesktopDevReady,
} from './readiness.ts';
export {
  type AwaitRestartGateOptions,
  awaitDesktopDevRestart,
  type CreateRestartGateProbesOptions,
  createRestartGateProbes,
  DEV_RESTART_WAIT_MS,
  prepareDesktopDevRestart,
  type RestartGateOptions,
  type RestartGateOutcome,
  type RestartGateProbes,
} from './restart-gate.ts';
export {
  liftRestartSeal,
  type PlaceRestartSealOptions,
  placeRestartSeal,
  RESTART_SEAL_TTL_MS,
  type ReadRestartSealsOptions,
  type RestartSeal,
  RestartSealSchema,
  readActiveRestartSeals,
} from './restart-seal.ts';
export {
  type FindSocketListenerOptions,
  findSocketListener,
  inspectSingleInstance,
  parseSocketListenerFromLsof,
  type SingleInstanceState,
  type SocketListenerCommandResult,
  singleInstanceSocketPath,
} from './single-instance.ts';
export {
  buildDesktopDevStackEnv,
  DEFAULT_DEV_APP_LOG_LEVEL,
  DEFAULT_NATIVE_LOG_ENV_VAR,
  type DesktopDevStackEnvOptions,
} from './stack-env.ts';
export {
  detectStaleModuleExports,
  extractRuntimeExports,
  extractStaticImports,
  type RuntimeExportSummary,
} from './vite-exports.ts';
export {
  classifyAnswer,
  type DiskFileStat,
  diskScriptFileForUrl,
  fileOf,
  httpPageWalkPorts,
  type ModuleAnswer,
  type ModuleFailure,
  type ModuleFailureKind,
  type ModuleImportCache,
  type ModuleImportCacheEntry,
  type PageWalk,
  type PageWalkPorts,
  STALE_MODULE_SETTLE_MS,
  type WalkPageOptions,
  walkPage,
} from './vite-graph.ts';
export {
  createViteMissedEventsPlugin,
  describeFsEventDropFlags,
  FSEVENT_DROP_FLAGS_MASK,
  FSEVENT_FLAG_KERNEL_DROPPED,
  FSEVENT_FLAG_MUST_SCAN_SUBDIRS,
  FSEVENT_FLAG_USER_DROPPED,
  type FsEventDropFlag,
  type FsEventsStopHandle,
  type FsEventsWatchSubscription,
  type ViteMissedEventsModuleNode,
  type ViteMissedEventsOptions,
  type ViteMissedEventsPlugin,
  type ViteMissedEventsServer,
} from './vite-missed-events.ts';
export {
  createTreeCpuShareMeter,
  DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS,
  type DevServerHttpProbeResult,
  descendantsOfAll,
  type FrozenTreePorts,
  frozenTree,
  type HttpProbeFetch,
  type HttpProbeFetchResponse,
  type HttpProbeOptions,
  httpAnswers,
  httpProbeDevServer,
  parseCpuTimeMs,
  parseProcessTreeCpu,
  readProcessTreeCpu,
  signalProcessList,
  type TreeCpuShareMeter,
  type TreeSignal,
} from './vite-probe.ts';
export {
  startViteSupervisor,
  type ViteSupervisor,
  type ViteSupervisorOptions,
} from './vite-supervisor.ts';
export {
  afterPageRestart,
  afterRestart,
  failureKey,
  INITIAL_PAGE_WATCH,
  initialViteWatch,
  judgeProbe,
  judgeWalk,
  type PageVerdict,
  type PageWatchState,
  silenceLimit,
  VITE_WATCH_LIMITS,
  type ViteRestartVerdict,
  type ViteVerdict,
  type ViteWatchLimits,
  type ViteWatchPorts,
  type ViteWatchState,
  watchVite,
  workingThroughSilence,
} from './vite-watch.ts';
