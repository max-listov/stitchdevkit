import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import {
  contractInt,
  contractNonEmptyString,
  contractSha256Hex,
  contractString,
  contractUtcInstant,
} from '../../contract/node-contract-primitives.ts';
import {
  type ContractShape,
  closedEnum,
  contractArray,
  contractLiteral,
  contractNullable,
  contractObject,
  contractOptional,
  contractUnion,
  openEnum,
  type ReaderJsonDocument,
  type ReaderOf,
  type WriterOf,
} from '../../contract/node-contract-shape.ts';
import { NodeEventCursorContract } from '../events/contract.ts';
import {
  type AppsSectionData,
  AppsSectionDataContract,
  type MemorySectionData,
  MemorySectionDataContract,
  type NodeSectionData,
  NodeSectionDataContract,
  type ReleasesSectionData,
  ReleasesSectionDataContract,
  type RunsSectionData,
  RunsSectionDataContract,
} from './section-contracts.ts';
import {
  type GateSectionData,
  GateSectionDataContract,
  type ScheduledSectionData,
  ScheduledSectionDataContract,
  type StandsSectionData,
  StandsSectionDataContract,
  type TrafficSwitchSectionData,
  TrafficSwitchSectionDataContract,
  type UnitsSectionData,
  UnitsSectionDataContract,
} from './section-contracts-extra.ts';
import type {
  NodeSnapshotSectionsReader,
  NodeSnapshotSectionsWriter,
  SectionEnvelopeReader,
  SectionEnvelopeWriter,
} from './section-envelope-types.ts';

export const NODE_SNAPSHOT_READ = 'node-snapshot-read';
export const NODE_SNAPSHOT_SCHEMA_ID = 'node-snapshot/v1';
export const NODE_SNAPSHOT_GZIP_SCHEMA_ID = 'node-snapshot-gzip/v1';

export type NodeSnapshotSectionName =
  | 'node'
  | 'apps'
  | 'releases'
  | 'runs'
  | 'memory'
  | 'gate'
  | 'stands'
  | 'trafficSwitch'
  | 'scheduled'
  | 'units';

export const NODE_SNAPSHOT_SECTION_NAMES: readonly NodeSnapshotSectionName[] = [
  'node',
  'apps',
  'releases',
  'runs',
  'memory',
  'gate',
  'stands',
  'trafficSwitch',
  'scheduled',
  'units',
];

export const NODE_SNAPSHOT_SECTION_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9-]{0,63}$/;

export const SectionRetiringMajorContract = contractObject({
  major: contractInt({ min: 1 }),
  lastRelease: contractNonEmptyString(64),
  removedAfter: contractUtcInstant(),
});

export const SectionMajorsContract = contractObject({
  served: contractInt({ min: 1 }),
  supported: contractArray(contractInt({ min: 1 })),
  retiring: contractArray(SectionRetiringMajorContract),
});
export const SectionMajorsSchema = SectionMajorsContract.reader;
export type SectionMajors = ReaderOf<typeof SectionMajorsContract>;
export type SectionMajorsWriter = WriterOf<typeof SectionMajorsContract>;

export const SectionEnvelopeStatusContract = closedEnum([
  'ok',
  'unchanged',
  'unavailable',
  'not-applicable',
  'unsupported',
]);
export const SectionEnvelopeStatusSchema = SectionEnvelopeStatusContract.reader;
export type SectionEnvelopeStatus = ReaderOf<typeof SectionEnvelopeStatusContract>;

export const SectionUnavailableReasonContract = openEnum([
  'read-failed',
  'corrupt-state',
  'permission-denied',
  'supervisor-unavailable',
  'timeout',
  'unknown',
]);

export const SectionNotApplicableReasonContract = openEnum([
  'no-scheduled-roles',
  'not-declared',
  'unsupported-platform',
  'feature-disabled',
  'unknown',
]);

export const SectionUnsupportedReasonContract = openEnum([
  'unknown-section',
  'unsupported-major',
]);

function sectionEnvelopeContract<SchemaId extends string, WriterData, ReaderData>(
  schemaId: SchemaId,
  dataContract: ContractShape<z.ZodType<WriterData>, z.ZodType<ReaderData>>,
): ContractShape<
  z.ZodType<SectionEnvelopeWriter<SchemaId, WriterData>>,
  z.ZodType<SectionEnvelopeReader<SchemaId, ReaderData>>
>;
function sectionEnvelopeContract(
  schemaId: string,
  dataContract: ContractShape<z.ZodType, z.ZodType>,
): ContractShape<z.ZodType, z.ZodType> {
  return contractUnion([
    contractObject({
      schema: contractLiteral(schemaId),
      status: contractLiteral('ok'),
      revision: contractSha256Hex(),
      observedAt: contractUtcInstant(),
      majors: SectionMajorsContract,
      data: dataContract,
    }),
    contractObject({
      schema: contractLiteral(schemaId),
      status: contractLiteral('unchanged'),
      revision: contractSha256Hex(),
      observedAt: contractUtcInstant(),
      majors: SectionMajorsContract,
    }),
    contractObject({
      status: contractLiteral('unavailable'),
      reason: SectionUnavailableReasonContract,
      detail: contractString({ max: 1_024 }),
      observedAt: contractUtcInstant(),
      majors: contractOptional(SectionMajorsContract),
    }),
    contractObject({
      status: contractLiteral('not-applicable'),
      reason: SectionNotApplicableReasonContract,
      detail: contractOptional(contractString({ max: 512 })),
      observedAt: contractUtcInstant(),
      majors: contractOptional(SectionMajorsContract),
    }),
    contractObject({
      status: contractLiteral('unsupported'),
      reason: contractOptional(SectionUnsupportedReasonContract),
      requestedMajors: contractOptional(contractArray(contractInt({ min: 1 }))),
      majors: contractOptional(SectionMajorsContract),
      observedAt: contractUtcInstant(),
    }),
  ]);
}

const UnknownSectionEnvelopeContract = contractObject({
  status: contractLiteral('unsupported'),
  reason: contractOptional(SectionUnsupportedReasonContract),
  requestedMajors: contractOptional(contractArray(contractInt({ min: 1 }))),
  majors: contractOptional(SectionMajorsContract),
  observedAt: contractUtcInstant(),
});
export type UnknownSectionEnvelope = ReaderOf<typeof UnknownSectionEnvelopeContract>;
export const UnknownSectionEnvelopeSchema: z.ZodType<UnknownSectionEnvelope> =
  UnknownSectionEnvelopeContract.reader;

/** Tolerant envelope shape for future sections that an older reader does not yet know. */
const FutureSectionEnvelopeReaderSchema = z.object({
  status: SectionEnvelopeStatusSchema,
});

export const NODE_SNAPSHOT_SECTION_CONTRACTS = {
  node: NodeSectionDataContract,
  apps: AppsSectionDataContract,
  releases: ReleasesSectionDataContract,
  runs: RunsSectionDataContract,
  memory: MemorySectionDataContract,
  gate: GateSectionDataContract,
  stands: StandsSectionDataContract,
  trafficSwitch: TrafficSwitchSectionDataContract,
  scheduled: ScheduledSectionDataContract,
  units: UnitsSectionDataContract,
};

const NodeSectionEnvelopeContract = sectionEnvelopeContract(
  'node/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.node,
);
const AppsSectionEnvelopeContract = sectionEnvelopeContract(
  'apps/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.apps,
);
const ReleasesSectionEnvelopeContract = sectionEnvelopeContract(
  'releases/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.releases,
);
const RunsSectionEnvelopeContract = sectionEnvelopeContract(
  'runs/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.runs,
);
const MemorySectionEnvelopeContract = sectionEnvelopeContract(
  'memory/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.memory,
);
const GateSectionEnvelopeContract = sectionEnvelopeContract(
  'gate/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.gate,
);
const StandsSectionEnvelopeContract = sectionEnvelopeContract(
  'stands/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.stands,
);
const TrafficSwitchSectionEnvelopeContract = sectionEnvelopeContract(
  'trafficSwitch/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.trafficSwitch,
);
const ScheduledSectionEnvelopeContract = sectionEnvelopeContract(
  'scheduled/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.scheduled,
);
const UnitsSectionEnvelopeContract = sectionEnvelopeContract(
  'units/v1',
  NODE_SNAPSHOT_SECTION_CONTRACTS.units,
);

const sectionsWriter = z
  .object({
    node: NodeSectionEnvelopeContract.writer.optional(),
    apps: AppsSectionEnvelopeContract.writer.optional(),
    releases: ReleasesSectionEnvelopeContract.writer.optional(),
    runs: RunsSectionEnvelopeContract.writer.optional(),
    memory: MemorySectionEnvelopeContract.writer.optional(),
    gate: GateSectionEnvelopeContract.writer.optional(),
    stands: StandsSectionEnvelopeContract.writer.optional(),
    trafficSwitch: TrafficSwitchSectionEnvelopeContract.writer.optional(),
    scheduled: ScheduledSectionEnvelopeContract.writer.optional(),
    units: UnitsSectionEnvelopeContract.writer.optional(),
  })
  .catchall(UnknownSectionEnvelopeContract.writer);

const sectionsReader = z
  .object({
    node: NodeSectionEnvelopeContract.reader.optional(),
    apps: AppsSectionEnvelopeContract.reader.optional(),
    releases: ReleasesSectionEnvelopeContract.reader.optional(),
    runs: RunsSectionEnvelopeContract.reader.optional(),
    memory: MemorySectionEnvelopeContract.reader.optional(),
    gate: GateSectionEnvelopeContract.reader.optional(),
    stands: StandsSectionEnvelopeContract.reader.optional(),
    trafficSwitch: TrafficSwitchSectionEnvelopeContract.reader.optional(),
    scheduled: ScheduledSectionEnvelopeContract.reader.optional(),
    units: UnitsSectionEnvelopeContract.reader.optional(),
  })
  .catchall(
    z.union([UnknownSectionEnvelopeContract.reader, FutureSectionEnvelopeReaderSchema]),
  );

const sectionsJsonSchema: ReaderJsonDocument = {
  type: 'object',
  properties: {
    node: NodeSectionEnvelopeContract.jsonSchema,
    apps: AppsSectionEnvelopeContract.jsonSchema,
    releases: ReleasesSectionEnvelopeContract.jsonSchema,
    runs: RunsSectionEnvelopeContract.jsonSchema,
    memory: MemorySectionEnvelopeContract.jsonSchema,
    gate: GateSectionEnvelopeContract.jsonSchema,
    stands: StandsSectionEnvelopeContract.jsonSchema,
    trafficSwitch: TrafficSwitchSectionEnvelopeContract.jsonSchema,
    scheduled: ScheduledSectionEnvelopeContract.jsonSchema,
    units: UnitsSectionEnvelopeContract.jsonSchema,
  },
  additionalProperties: true,
};

const NodeSnapshotSectionsContract: ContractShape<
  z.ZodType<NodeSnapshotSectionsWriter>,
  z.ZodType<NodeSnapshotSectionsReader>
> = {
  writer: sectionsWriter,
  reader: sectionsReader,
  jsonSchema: sectionsJsonSchema,
  requiredInWriter: true,
  requiredInReader: true,
};

const NodeSnapshotContractDef = contractObject(
  {
    schema: contractLiteral(NODE_SNAPSHOT_SCHEMA_ID),
    nodeId: contractNonEmptyString(128),
    bootId: contractNullable(contractNonEmptyString(128)),
    observedAt: contractUtcInstant(),
    revision: contractSha256Hex(),
    eventCursor: contractNullable(NodeEventCursorContract),
    sections: NodeSnapshotSectionsContract,
    ignoredFields: contractOptional(contractArray(contractNonEmptyString(128))),
  },
  { title: NODE_SNAPSHOT_SCHEMA_ID },
);

export type NodeSnapshotWriter = {
  schema: typeof NODE_SNAPSHOT_SCHEMA_ID;
  nodeId: string;
  bootId: string | null;
  observedAt: string;
  revision: string;
  eventCursor: string | null;
  sections: NodeSnapshotSectionsWriter;
  ignoredFields?: string[];
};
export type NodeSnapshot = {
  schema: typeof NODE_SNAPSHOT_SCHEMA_ID;
  nodeId: string;
  bootId: string | null;
  observedAt: string;
  revision: string;
  eventCursor: string | null;
  sections: NodeSnapshotSectionsReader;
  ignoredFields?: string[];
};
export const NodeSnapshotContract: ContractShape<
  z.ZodType<NodeSnapshotWriter>,
  z.ZodType<NodeSnapshot>
> = NodeSnapshotContractDef;
export const NodeSnapshotWriterSchema: z.ZodType<NodeSnapshotWriter> =
  NodeSnapshotContract.writer;
export const NodeSnapshotSchema: z.ZodType<NodeSnapshot> = NodeSnapshotContract.reader;

export const NodeSnapshotReadInputSchema = z.strictObject({
  sections: z
    .array(z.string().regex(NODE_SNAPSHOT_SECTION_NAME_PATTERN))
    .min(1)
    .max(32)
    .optional(),
  known: z
    .record(z.string().regex(NODE_SNAPSHOT_SECTION_NAME_PATTERN), Sha256HexSchema)
    .optional(),
  accept: z
    .record(
      z.string().regex(NODE_SNAPSHOT_SECTION_NAME_PATTERN),
      z.array(z.number().int().min(1).max(99)).min(1).max(16),
    )
    .optional(),
  acceptGzip: z.literal(true).optional(),
});
export type NodeSnapshotReadInput = z.input<typeof NodeSnapshotReadInputSchema>;
export type NodeSnapshotReadParsedInput = z.infer<typeof NodeSnapshotReadInputSchema>;

/** Also export individual envelope schemas and types for consumers decoding one section at a time. */
export type NodeSectionEnvelope = SectionEnvelopeReader<'node/v1', NodeSectionData>;
export const NodeSectionEnvelopeSchema: z.ZodType<NodeSectionEnvelope> =
  NodeSectionEnvelopeContract.reader;
export type AppsSectionEnvelope = SectionEnvelopeReader<'apps/v1', AppsSectionData>;
export const AppsSectionEnvelopeSchema: z.ZodType<AppsSectionEnvelope> =
  AppsSectionEnvelopeContract.reader;
export type ReleasesSectionEnvelope = SectionEnvelopeReader<
  'releases/v1',
  ReleasesSectionData
>;
export const ReleasesSectionEnvelopeSchema: z.ZodType<ReleasesSectionEnvelope> =
  ReleasesSectionEnvelopeContract.reader;
export type RunsSectionEnvelope = SectionEnvelopeReader<'runs/v1', RunsSectionData>;
export const RunsSectionEnvelopeSchema: z.ZodType<RunsSectionEnvelope> =
  RunsSectionEnvelopeContract.reader;
export type MemorySectionEnvelope = SectionEnvelopeReader<'memory/v1', MemorySectionData>;
export const MemorySectionEnvelopeSchema: z.ZodType<MemorySectionEnvelope> =
  MemorySectionEnvelopeContract.reader;
export type GateSectionEnvelope = SectionEnvelopeReader<'gate/v1', GateSectionData>;
export const GateSectionEnvelopeSchema: z.ZodType<GateSectionEnvelope> =
  GateSectionEnvelopeContract.reader;
export type StandsSectionEnvelope = SectionEnvelopeReader<'stands/v1', StandsSectionData>;
export const StandsSectionEnvelopeSchema: z.ZodType<StandsSectionEnvelope> =
  StandsSectionEnvelopeContract.reader;
export type TrafficSwitchSectionEnvelope = SectionEnvelopeReader<
  'trafficSwitch/v1',
  TrafficSwitchSectionData
>;
export const TrafficSwitchSectionEnvelopeSchema: z.ZodType<TrafficSwitchSectionEnvelope> =
  TrafficSwitchSectionEnvelopeContract.reader;
export type ScheduledSectionEnvelope = SectionEnvelopeReader<
  'scheduled/v1',
  ScheduledSectionData
>;
export const ScheduledSectionEnvelopeSchema: z.ZodType<ScheduledSectionEnvelope> =
  ScheduledSectionEnvelopeContract.reader;
export type UnitsSectionEnvelope = SectionEnvelopeReader<'units/v1', UnitsSectionData>;
export const UnitsSectionEnvelopeSchema: z.ZodType<UnitsSectionEnvelope> =
  UnitsSectionEnvelopeContract.reader;
