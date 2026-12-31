import type { z } from 'zod';
import {
  ContractDeploymentIdentityContract,
  contractBoolean,
  contractGitSha,
  contractInt,
  contractNonEmptyString,
  contractNonNegInt,
  contractString,
  contractUtcInstant,
  MetricEvidenceContract,
} from '../../contract/node-contract-primitives.ts';
import {
  type ContractShape,
  contractAdded,
  contractArray,
  contractNullable,
  contractObject,
  contractOptional,
  NodeAppConditionContract,
  openEnum,
  type ReaderOf,
  type WriterOf,
} from '../../contract/node-contract-shape.ts';
import {
  NodeMemoryPauseHistoryEntryContract,
  RunKindContract,
} from '../../contract/node-memory-pause-contract.ts';
import { NodeEventRefContract } from '../events/contract.ts';

/*
 * Sections 1-5 of `node-snapshot/v1`: `node`, `apps`, `releases`, `runs`, `memory`.
 * Pure browser-safe contracts built with `node-contract-shape.ts` (imports `zod` only).
 */

const NodeCapabilityContract = contractObject({
  id: contractNonEmptyString(128),
  version: contractInt({ min: 1 }),
});

const NodeRuntimeSummaryContract = contractObject({
  kind: contractNonEmptyString(64),
  version: contractNullable(contractNonEmptyString(128)),
  executable: contractNullable(contractNonEmptyString(512)),
});

const NodeSectionDataContractDef = contractObject(
  {
    nodeId: contractNonEmptyString(128),
    environment: openEnum(['production', 'staging', 'development', 'preview', 'local']),
    hostname: contractNonEmptyString(256),
    bootId: contractNullable(contractNonEmptyString(128)),
    bootedAt: contractNullable(contractUtcInstant()),
    devkitVersion: contractNonEmptyString(64),
    platform: openEnum(['linux', 'darwin']),
    arch: contractNonEmptyString(32),
    supervisor: openEnum(['systemd', 'launchd', 'none']),
    capabilities: contractArray(NodeCapabilityContract),
    limits: contractObject({
      maxConcurrentReads: contractInt({ min: 1 }),
      maxWaitingReads: contractInt({ min: 1 }),
      maxSnapshotBytes: contractInt({ min: 1 }),
    }),
    runtimes: contractArray(NodeRuntimeSummaryContract),
    observedAt: contractUtcInstant(),
  },
  { title: 'node-section/v1' },
);
export type NodeSectionData = ReaderOf<typeof NodeSectionDataContractDef>;
export type NodeSectionDataWriter = WriterOf<typeof NodeSectionDataContractDef>;
export const NodeSectionDataContract: ContractShape<
  z.ZodType<NodeSectionDataWriter>,
  z.ZodType<NodeSectionData>
> = NodeSectionDataContractDef;
export const NodeSectionDataSchema: z.ZodType<NodeSectionData> =
  NodeSectionDataContractDef.reader;

const AppPresentationAssetContract = contractObject({
  status: openEnum(['available', 'unavailable']),
  sha256: contractOptional(contractNonEmptyString(64)),
  bytes: contractOptional(contractNonNegInt()),
  mediaType: contractOptional(contractNonEmptyString(64)),
  reason: contractOptional(contractNonEmptyString(64)),
});

const AppPresentationContract = contractObject({
  icon: contractNullable(contractNonEmptyString(128)),
  shortName: contractOptional(contractNullable(contractNonEmptyString(64))),
  asset: contractNullable(AppPresentationAssetContract),
});

const AppRuntimeContract = contractObject({
  interpreter: contractNullable(contractNonEmptyString(64)),
  version: contractNullable(contractNonEmptyString(128)),
});

const AppMetricsContract = contractObject({
  cpuUsageNSec: contractNullable(contractNonEmptyString(32)),
  memoryCurrentBytes: contractNullable(contractNonNegInt()),
  memoryPeakBytes: contractNullable(contractNonNegInt()),
  memoryLimitBytes: contractNullable(contractNonNegInt()),
  tasksCurrent: contractNullable(contractNonNegInt()),
  tasksMax: contractNullable(contractNonNegInt()),
  ioReadBytes: contractNullable(contractNonEmptyString(32)),
  ioWriteBytes: contractNullable(contractNonEmptyString(32)),
  metricEvidence: contractObject({
    cpuUsageNSec: MetricEvidenceContract,
    memoryCurrentBytes: MetricEvidenceContract,
    ioReadBytes: MetricEvidenceContract,
    ioWriteBytes: MetricEvidenceContract,
  }),
});

const AppPortContract = contractObject({
  role: contractNonEmptyString(128),
  port: contractInt({ min: 1, max: 65_535 }),
  standbyPort: contractOptional(contractNullable(contractInt({ min: 1, max: 65_535 }))),
  protocol: contractOptional(contractNonEmptyString(16)),
});

const AppRouteContract = contractObject({
  domain: contractNonEmptyString(256),
  target: contractNonEmptyString(128),
  status: openEnum(['active', 'inactive', 'pending', 'unknown']),
  routeId: contractAdded(contractNullable(contractNonEmptyString(128))),
  pathPrefix: contractAdded(contractNullable(contractNonEmptyString(256))),
  upstream: contractAdded(contractNullable(contractNonEmptyString(512))),
  switchStatus: contractAdded(
    contractNullable(
      openEnum([
        'bound',
        'missing',
        'target-mismatch',
        'host-conflict',
        'switch-absent',
        'not-measured',
      ]),
    ),
  ),
  switchService: contractAdded(contractNullable(contractNonEmptyString(128))),
  switchActiveTarget: contractAdded(contractNullable(contractNonEmptyString(256))),
  switchHosts: contractAdded(contractArray(contractNonEmptyString(256))),
  switchDetail: contractAdded(contractNullable(contractString({ max: 512 }))),
});

const AppProbeContract = contractObject({
  status: openEnum(['healthy', 'unhealthy', 'not-configured', 'skipped', 'unknown']),
  checkedAt: contractNullable(contractUtcInstant()),
  kind: contractAdded(
    contractNullable(openEnum(['http', 'application-state', 'process'])),
  ),
  path: contractAdded(contractNullable(contractNonEmptyString(512))),
  url: contractAdded(contractNullable(contractNonEmptyString(1_024))),
});

/** The last start, stop, restart or remove of the application, from the node's control journal. */
const AppLastControlContract = contractObject({
  at: contractUtcInstant(),
  action: openEnum(['start', 'stop', 'restart', 'remove']),
  surface: openEnum([
    'apps-console',
    'devkit-dev',
    'devkit-process',
    'quick-run',
    'apps-restart',
    'typed-call',
    'node-dev-stand',
    'auto-park',
  ]),
  outcome: openEnum(['ok', 'failed', 'cancelled', 'unsupported', 'refused']),
  actorKind: openEnum(['agent', 'human', 'ci', 'unknown']),
  /** Who, in words: a person's name, an agent's harness and session, a CI provider. */
  actor: contractNullable(contractNonEmptyString(256)),
  /** The StitchWire service of a typed call, as the node verified it. */
  caller: contractNullable(contractNonEmptyString(256)),
  detail: contractNullable(contractNonEmptyString(512)),
});

const AppLastFailureContract = contractObject({
  at: contractNullable(contractUtcInstant()),
  kind: openEnum([
    'oom-killed',
    'crash',
    'exit-nonzero',
    'signal',
    'start-limit',
    'timeout',
    'unknown',
  ]),
  ref: contractNullable(NodeEventRefContract),
});

const NodeSnapshotAppItemContract = contractObject({
  deployment: ContractDeploymentIdentityContract,
  role: contractNonEmptyString(128),
  selector: contractNonEmptyString(384),
  alias: contractNullable(contractNonEmptyString(256)),
  unit: contractNonEmptyString(256),
  source: openEnum(['release', 'dev-stand', 'quick-run', 'ad-hoc']),
  management: contractAdded(openEnum(['release', 'declared', 'ad-hoc'])),
  presentation: contractNullable(AppPresentationContract),
  productRelease: contractNullable(contractNonEmptyString(128)),
  releaseSha: contractNullable(contractGitSha()),
  repositoryId: contractNullable(contractNonEmptyString(200)),
  state: openEnum([
    'running',
    'starting',
    'stopping',
    'stopped',
    'failed',
    'degraded',
    'scheduled',
    'missing',
    'observer-unknown',
  ]),
  condition: NodeAppConditionContract,
  incident: openEnum([
    'none',
    'oom-killed',
    'crash-loop',
    'start-limit',
    'failed-exit',
    'probe-failed',
    'missing-unit',
    'policy-drift',
    'operator-stopped',
    'unknown',
  ]),
  restarts: contractNullable(contractNonNegInt()),
  nextRestartDelayMs: contractNullable(contractNonNegInt()),
  invocationId: contractNullable(contractNonEmptyString(64)),
  activeEnteredAt: contractNullable(contractUtcInstant()),
  mainPid: contractNullable(contractNonNegInt()),
  workingDirectory: contractNullable(contractNonEmptyString(1_024)),
  runtime: AppRuntimeContract,
  metrics: AppMetricsContract,
  ports: contractArray(AppPortContract),
  routes: contractArray(AppRouteContract),
  probe: AppProbeContract,
  lastFailure: contractNullable(AppLastFailureContract),
  lastControl: contractAdded(contractNullable(AppLastControlContract)),
});

const AppsSectionDataContractDef = contractObject(
  {
    items: contractArray(NodeSnapshotAppItemContract),
  },
  { title: 'apps-section/v1' },
);
export type AppsSectionData = ReaderOf<typeof AppsSectionDataContractDef>;
export type AppsSectionDataWriter = WriterOf<typeof AppsSectionDataContractDef>;
export const AppsSectionDataContract: ContractShape<
  z.ZodType<AppsSectionDataWriter>,
  z.ZodType<AppsSectionData>
> = AppsSectionDataContractDef;
export const AppsSectionDataSchema: z.ZodType<AppsSectionData> =
  AppsSectionDataContractDef.reader;

const RetainedGenerationContract = contractObject({
  releaseSha: contractGitSha(),
  productRelease: contractNullable(contractNonEmptyString(128)),
  recordedAt: contractNullable(contractUtcInstant()),
  active: contractBoolean(),
  manifestPresent: contractBoolean(),
});

const ReleaseDeploymentSummaryContract = contractObject({
  identity: ContractDeploymentIdentityContract,
  repositoryId: contractNullable(contractNonEmptyString(200)),
  runtimeRoot: contractNonEmptyString(1_024),
  activeReleaseSha: contractNullable(contractGitSha()),
  productRelease: contractNullable(contractNonEmptyString(128)),
  registeredAt: contractUtcInstant(),
  targets: contractArray(
    contractObject({
      id: contractNonEmptyString(128),
      kind: openEnum(['systemd', 'static', 'scheduled', 'desktop', 'other']),
      unit: contractNullable(contractNonEmptyString(256)),
      lifecycle: openEnum(['continuous', 'scheduled', 'static', 'other']),
    }),
  ),
  retained: contractArray(RetainedGenerationContract),
});

const ReleasesSectionDataContractDef = contractObject(
  {
    deployments: contractArray(ReleaseDeploymentSummaryContract),
    observation: contractObject({
      status: openEnum(['ok', 'unavailable']),
      reason: contractOptional(contractNonEmptyString(128)),
      detail: contractOptional(contractString({ max: 512 })),
    }),
    publications: contractArray(
      contractObject({
        id: contractNonEmptyString(256),
        status: openEnum([
          'pending',
          'running',
          'succeeded',
          'failed',
          'cancelled',
          'superseded',
          'unknown',
        ]),
        projectId: contractNonEmptyString(128),
        deploymentId: contractNonEmptyString(128),
        environment: contractNonEmptyString(64),
        releaseSha: contractNullable(contractGitSha()),
        updatedAt: contractNullable(contractUtcInstant()),
        /** What a publication is: the registry, the package, its version and the stage it reached. */
        registry: contractAdded(contractNonEmptyString(64)),
        packageName: contractAdded(contractNonEmptyString(214)),
        version: contractAdded(contractNonEmptyString(64)),
        stage: contractAdded(contractNonEmptyString(64)),
      }),
    ),
    databases: contractArray(
      contractObject({
        id: contractNonEmptyString(256),
        engine: contractNonEmptyString(64),
        status: openEnum(['ok', 'degraded', 'unavailable', 'unknown']),
        detail: contractOptional(contractNullable(contractString({ max: 512 }))),
      }),
    ),
  },
  { title: 'releases-section/v1' },
);
export type ReleasesSectionData = ReaderOf<typeof ReleasesSectionDataContractDef>;
export type ReleasesSectionDataWriter = WriterOf<typeof ReleasesSectionDataContractDef>;
export const ReleasesSectionDataContract: ContractShape<
  z.ZodType<ReleasesSectionDataWriter>,
  z.ZodType<ReleasesSectionData>
> = ReleasesSectionDataContractDef;
export const ReleasesSectionDataSchema: z.ZodType<ReleasesSectionData> =
  ReleasesSectionDataContractDef.reader;

const RunUsageContract = contractObject({
  cpuUsageNSec: contractNullable(contractNonEmptyString(32)),
  memoryCurrentBytes: contractNullable(contractNonNegInt()),
  metricEvidence: contractObject({
    cpuUsageNSec: MetricEvidenceContract,
    memoryCurrentBytes: MetricEvidenceContract,
  }),
});

/** Who put a run first, on whose word, why and until when (`node-run-queue raise`). */
const RunRaiseSummaryContract = contractObject({
  reason: contractNonEmptyString(512),
  source: contractNullable(contractNonEmptyString(512)),
  by: contractNullable(contractNonEmptyString(160)),
  until: contractUtcInstant(),
});

const ActiveRunSummaryContract = contractObject({
  id: contractNonEmptyString(128),
  label: contractNonEmptyString(256),
  kind: openEnum(['test', 'build', 'gate', 'release', 'other']),
  requestedMemoryMb: contractNonNegInt(),
  pid: contractNullable(contractNonNegInt()),
  scopeUnit: contractNullable(contractNonEmptyString(256)),
  startedAt: contractUtcInstant(),
  usage: RunUsageContract,
  raised: contractAdded(contractNullable(RunRaiseSummaryContract)),
  /** It has the place kept for short runs, beside the ordinary ones. */
  shortPlace: contractAdded(contractBoolean()),
  /** It has the place of the resource it needs, and no ordinary one. */
  resourcePlace: contractAdded(contractBoolean()),
  /** How long such a run usually takes; `null` when too few are known. */
  usualMs: contractAdded(contractNullable(contractNonNegInt())),
  /** The word that started it out of turn, above the limit when every place was taken. */
  outOfTurn: contractAdded(
    contractNullable(
      contractObject({
        words: contractNonEmptyString(512),
        source: contractNonEmptyString(512),
        /** Until when its project may start other runs by it; `null` for a word of one run. */
        until: contractNullable(contractUtcInstant()),
      }),
    ),
  ),
});

const QueuedRunSummaryContract = contractObject({
  id: contractNonEmptyString(128),
  label: contractNonEmptyString(256),
  kind: openEnum(['test', 'build', 'gate', 'release', 'other']),
  requestedMemoryMb: contractNonNegInt(),
  enqueuedAt: contractUtcInstant(),
  /** The id to raise it by: `node-run-queue raise --run <waitId>`. */
  waitId: contractAdded(contractNonEmptyString(64)),
  /** The number it will have in its place and in the history; `null` when it has none yet. */
  runId: contractAdded(contractNullable(contractNonEmptyString(64))),
  project: contractAdded(contractNullable(contractNonEmptyString(256))),
  raised: contractAdded(contractNullable(RunRaiseSummaryContract)),
  /** Known to be short: it goes before the long runs. */
  short: contractAdded(contractBoolean()),
  /** It waits for the place of the resource it needs, and for no ordinary one. */
  resourcePlace: contractAdded(contractBoolean()),
  /** Why it goes as a long one; `null` for a short one. */
  whyLong: contractAdded(contractNullable(contractNonEmptyString(256))),
  usualMs: contractAdded(contractNullable(contractNonNegInt())),
  /** About how long it still waits when every run takes its usual time. */
  expectedWaitMs: contractAdded(contractNullable(contractNonNegInt())),
  /** It waits by the rules of an earlier DevKit, which knows no short runs. */
  earlierDevkit: contractAdded(contractBoolean()),
});

const RunsSectionDataContractDef = contractObject(
  {
    limits: contractObject({
      maxConcurrentRuns: contractNonNegInt(),
      maxMemoryMb: contractNonNegInt(),
    }),
    active: contractArray(ActiveRunSummaryContract),
    queued: contractArray(QueuedRunSummaryContract),
  },
  { title: 'runs-section/v1' },
);
export type RunsSectionData = ReaderOf<typeof RunsSectionDataContractDef>;
export type RunsSectionDataWriter = WriterOf<typeof RunsSectionDataContractDef>;
export const RunsSectionDataContract: ContractShape<
  z.ZodType<RunsSectionDataWriter>,
  z.ZodType<RunsSectionData>
> = RunsSectionDataContractDef;
export const RunsSectionDataSchema: z.ZodType<RunsSectionData> =
  RunsSectionDataContractDef.reader;

const MemoryPauseItemContract = contractObject({
  unit: contractNonEmptyString(256),
  standId: contractNullable(contractNonEmptyString(128)),
  roleId: contractNullable(contractNonEmptyString(128)),
  reason: openEnum(['run-headroom', 'manual', 'release', 'unknown']),
  pausedAt: contractNullable(contractUtcInstant()),
  resumedAt: contractNullable(contractUtcInstant()),
  active: contractBoolean(),
  runId: contractNullable(contractNonEmptyString(128)),
  /** The run that holds the pause: its process, its task and when it is expected to give the stand back. */
  pid: contractAdded(contractNullable(contractInt({ min: 1 }))),
  label: contractAdded(contractNullable(contractString({ min: 1 }))),
  project: contractAdded(contractNullable(contractString({ min: 1 }))),
  kind: contractAdded(contractNullable(RunKindContract)),
  expectedReturnAt: contractAdded(contractNullable(contractUtcInstant())),
});

const MemoryPauseHistoryItemContract = contractObject({
  unit: contractNonEmptyString(256),
  action: openEnum(['paused', 'resumed', 'failed', 'drift']),
  at: contractUtcInstant(),
  runId: contractNullable(contractNonEmptyString(128)),
  detail: contractNullable(contractString({ max: 512 })),
});

const MemoryDriftItemContract = contractObject({
  unit: contractNonEmptyString(256),
  expected: openEnum(['paused', 'running']),
  actual: contractNonEmptyString(64),
  detail: contractNullable(contractString({ max: 512 })),
});

const MemorySectionDataContractDef = contractObject(
  {
    envelope: contractObject({
      concurrentRuns: contractNonNegInt(),
      memoryMb: contractNonNegInt(),
      hostTotalMb: contractNullable(contractNonNegInt()),
      reservedMb: contractNullable(contractNonNegInt()),
      headroomMb: contractNullable(contractNonNegInt()),
    }),
    pauses: contractArray(MemoryPauseItemContract),
    history: contractArray(MemoryPauseHistoryItemContract),
    configured: contractObject({
      pause: contractArray(contractNonEmptyString(256)),
      keep: contractArray(contractNonEmptyString(256)),
    }),
    drift: contractArray(MemoryDriftItemContract),
    /**
     * Each run's closed pause as the node recorded it (`node-stand-pauses-read`): the stands with
     * their reasons, when it ended, whether the run was interrupted and how the stands came back.
     * `history` above flattens the same records to one line per unit.
     */
    pauseRuns: contractAdded(contractArray(NodeMemoryPauseHistoryEntryContract)),
  },
  { title: 'memory-section/v1' },
);
export type MemorySectionData = ReaderOf<typeof MemorySectionDataContractDef>;
export type MemorySectionDataWriter = WriterOf<typeof MemorySectionDataContractDef>;
export const MemorySectionDataContract: ContractShape<
  z.ZodType<MemorySectionDataWriter>,
  z.ZodType<MemorySectionData>
> = MemorySectionDataContractDef;
export const MemorySectionDataSchema: z.ZodType<MemorySectionData> =
  MemorySectionDataContractDef.reader;
