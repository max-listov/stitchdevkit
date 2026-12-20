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
} from '../../contract/node-contract-primitives.ts';
import {
  type ContractShape,
  contractAdded,
  contractArray,
  contractNullable,
  contractObject,
  NodeAppConditionContract,
  openEnum,
  type ReaderOf,
  type WriterOf,
} from '../../contract/node-contract-shape.ts';
import { NodeRouteL7MetricsContractDef } from '../route-logs/contract.ts';

/*
 * Sections 6-10 of `node-snapshot/v1`: `gate`, `stands`, `trafficSwitch`, `scheduled`, `units`.
 * Pure browser-safe contracts built with `node-contract-shape.ts` (imports `zod` only).
 */

const GateIndexEntryContract = contractObject({
  key: contractNonEmptyString(256),
  projectId: contractNullable(contractNonEmptyString(128)),
  repositoryId: contractNullable(contractNonEmptyString(200)),
  gitSha: contractNullable(contractGitSha()),
  gate: contractNonEmptyString(128),
  verdict: openEnum(['pass', 'fail', 'stale', 'unknown']),
  recordedAt: contractUtcInstant(),
  fresh: contractBoolean(),
  expiresAt: contractNullable(contractUtcInstant()),
  durationMs: contractNullable(contractNonNegInt()),
});

const GateSectionDataContractDef = contractObject(
  {
    indexPath: contractNullable(contractNonEmptyString(1_024)),
    entries: contractArray(GateIndexEntryContract),
  },
  { title: 'gate-section/v1' },
);
export type GateSectionData = ReaderOf<typeof GateSectionDataContractDef>;
export type GateSectionDataWriter = WriterOf<typeof GateSectionDataContractDef>;
export const GateSectionDataContract: ContractShape<
  z.ZodType<GateSectionDataWriter>,
  z.ZodType<GateSectionData>
> = GateSectionDataContractDef;
export const GateSectionDataSchema: z.ZodType<GateSectionData> =
  GateSectionDataContractDef.reader;

const StandItemContract = contractObject({
  standId: contractNonEmptyString(128),
  projectId: contractNullable(contractNonEmptyString(128)),
  /** The root the stand is declared in, where `devkit dev` runs. */
  projectRoot: contractNonEmptyString(1_024),
  repositoryId: contractNullable(contractNonEmptyString(200)),
  roleId: contractNonEmptyString(128),
  unit: contractNonEmptyString(256),
  kind: openEnum(['systemd', 'quick-run', 'declared']),
  state: openEnum([
    'running',
    'stopped',
    'paused',
    'failed',
    'scheduled',
    'missing',
    'unknown',
  ]),
  condition: NodeAppConditionContract,
  paused: contractBoolean(),
  pauseReason: contractNullable(contractNonEmptyString(128)),
  pinned: contractBoolean(),
  pinExpiresAt: contractNullable(contractUtcInstant()),
  workingDirectory: contractNullable(contractNonEmptyString(1_024)),
  activeEnteredAt: contractNullable(contractUtcInstant()),
  mainPid: contractNullable(contractNonNegInt()),
  /**
   * Whether the role starts at boot: its unit (a scheduled role's timer) is enabled. `false` after
   * `devkit dev down --persist`; null when the node cannot say, such as for a unit it lacks.
   */
  startsAtBoot: contractAdded(contractNullable(contractBoolean())),
});

/** A development stand as `node-dev-stands-read` keeps it, beside its roles in `items`. */
const StandLifecycleContract = contractObject({
  standId: contractNonEmptyString(128),
  projectId: contractNullable(contractNonEmptyString(128)),
  lifecycle: openEnum(['hot', 'idle', 'cold', 'pinned', 'unknown']),
  since: contractNullable(contractUtcInstant()),
  permanent: contractBoolean(),
  pin: contractNullable(
    contractObject({
      until: contractUtcInstant(),
      reason: contractNonEmptyString(512),
      setBy: contractNonEmptyString(256),
      setAt: contractUtcInstant(),
    }),
  ),
  reclaimableBytes: contractNullable(contractNonNegInt()),
  lastFreedBytes: contractNullable(contractNonNegInt()),
});

const StandsSectionDataContractDef = contractObject(
  {
    items: contractArray(StandItemContract),
    /** Whether the node declares stands at all, and whether it parks idle ones by itself. */
    policyConfigured: contractAdded(contractBoolean()),
    autoParkEnabled: contractAdded(contractBoolean()),
    stands: contractAdded(contractArray(StandLifecycleContract)),
  },
  { title: 'stands-section/v1' },
);
export type StandsSectionData = ReaderOf<typeof StandsSectionDataContractDef>;
export type StandsSectionDataWriter = WriterOf<typeof StandsSectionDataContractDef>;
export const StandsSectionDataContract: ContractShape<
  z.ZodType<StandsSectionDataWriter>,
  z.ZodType<StandsSectionData>
> = StandsSectionDataContractDef;
export const StandsSectionDataSchema: z.ZodType<StandsSectionData> =
  StandsSectionDataContractDef.reader;

const TrafficSwitchDomainContract = contractObject({
  domain: contractNonEmptyString(256),
  activeBackend: contractNullable(contractNonEmptyString(256)),
  standbyBackend: contractNullable(contractNonEmptyString(256)),
  healthy: contractNullable(contractBoolean()),
});

const TrafficSwitchSectionDataContractDef = contractObject(
  {
    declared: contractBoolean(),
    provider: openEnum(['nginx', 'caddy', 'haproxy', 'none', 'unknown']),
    status: openEnum(['ready', 'degraded', 'unavailable', 'not-applicable']),
    domains: contractArray(TrafficSwitchDomainContract),
    detail: contractNullable(contractString({ max: 512 })),
    l7: contractAdded(contractNullable(NodeRouteL7MetricsContractDef)),
  },
  { title: 'traffic-switch-section/v1' },
);
export type TrafficSwitchSectionData = ReaderOf<
  typeof TrafficSwitchSectionDataContractDef
>;
export type TrafficSwitchSectionDataWriter = WriterOf<
  typeof TrafficSwitchSectionDataContractDef
>;
export const TrafficSwitchSectionDataContract: ContractShape<
  z.ZodType<TrafficSwitchSectionDataWriter>,
  z.ZodType<TrafficSwitchSectionData>
> = TrafficSwitchSectionDataContractDef;
export const TrafficSwitchSectionDataSchema: z.ZodType<TrafficSwitchSectionData> =
  TrafficSwitchSectionDataContractDef.reader;

const ScheduledLastRunContract = contractObject({
  startedAt: contractNullable(contractUtcInstant()),
  finishedAt: contractNullable(contractUtcInstant()),
  exitCode: contractNullable(contractInt()),
  result: openEnum(['succeeded', 'failed', 'timed-out', 'aborted', 'unknown']),
  durationMs: contractNullable(contractNonNegInt()),
});

const ScheduledRoleItemContract = contractObject({
  deployment: ContractDeploymentIdentityContract,
  role: contractNonEmptyString(128),
  unit: contractNonEmptyString(256),
  timer: contractNonEmptyString(256),
  schedule: contractNullable(contractNonEmptyString(256)),
  timerState: openEnum(['armed', 'inactive', 'failed', 'missing', 'unknown']),
  condition: NodeAppConditionContract,
  nextRunAt: contractNullable(contractUtcInstant()),
  lastRun: contractNullable(ScheduledLastRunContract),
});

const ScheduledSectionDataContractDef = contractObject(
  {
    items: contractArray(ScheduledRoleItemContract),
  },
  { title: 'scheduled-section/v1' },
);
export type ScheduledSectionData = ReaderOf<typeof ScheduledSectionDataContractDef>;
export type ScheduledSectionDataWriter = WriterOf<typeof ScheduledSectionDataContractDef>;
export const ScheduledSectionDataContract: ContractShape<
  z.ZodType<ScheduledSectionDataWriter>,
  z.ZodType<ScheduledSectionData>
> = ScheduledSectionDataContractDef;
export const ScheduledSectionDataSchema: z.ZodType<ScheduledSectionData> =
  ScheduledSectionDataContractDef.reader;

const HostUnitItemContract = contractObject({
  unit: contractNonEmptyString(256),
  kind: openEnum(['service', 'timer', 'scope', 'socket', 'other']),
  loadState: contractNonEmptyString(64),
  activeState: contractNonEmptyString(64),
  subState: contractNonEmptyString(64),
  condition: NodeAppConditionContract,
  attribution: openEnum([
    'devkit-release',
    'devkit-dev',
    'devkit-run',
    'third-party-declared',
    'undeclared',
  ]),
  owner: contractNullable(contractNonEmptyString(256)),
  description: contractNullable(contractString({ max: 512 })),
});

const UnitsSectionDataContractDef = contractObject(
  {
    items: contractArray(HostUnitItemContract),
  },
  { title: 'units-section/v1' },
);
export type UnitsSectionData = ReaderOf<typeof UnitsSectionDataContractDef>;
export type UnitsSectionDataWriter = WriterOf<typeof UnitsSectionDataContractDef>;
export const UnitsSectionDataContract: ContractShape<
  z.ZodType<UnitsSectionDataWriter>,
  z.ZodType<UnitsSectionData>
> = UnitsSectionDataContractDef;
export const UnitsSectionDataSchema: z.ZodType<UnitsSectionData> =
  UnitsSectionDataContractDef.reader;
