import type { OpenEnumValue } from '../../contract/node-contract-shape.ts';
import type {
  AppsSectionData,
  AppsSectionDataWriter,
  MemorySectionData,
  MemorySectionDataWriter,
  NodeSectionData,
  NodeSectionDataWriter,
  ReleasesSectionData,
  ReleasesSectionDataWriter,
  RunsSectionData,
  RunsSectionDataWriter,
} from './section-contracts.ts';
import type {
  GateSectionData,
  GateSectionDataWriter,
  ScheduledSectionData,
  ScheduledSectionDataWriter,
  StandsSectionData,
  StandsSectionDataWriter,
  TrafficSwitchSectionData,
  TrafficSwitchSectionDataWriter,
  UnitsSectionData,
  UnitsSectionDataWriter,
} from './section-contracts-extra.ts';

export type SectionUnavailableReasonValue =
  | 'read-failed'
  | 'corrupt-state'
  | 'permission-denied'
  | 'supervisor-unavailable'
  | 'timeout'
  | 'unknown';

export type SectionNotApplicableReasonValue =
  | 'no-scheduled-roles'
  | 'not-declared'
  | 'unsupported-platform'
  | 'feature-disabled'
  | 'unknown';

export type SectionUnsupportedReasonValue = 'unknown-section' | 'unsupported-major';

export type SectionMajorsShape = {
  served: number;
  supported: number[];
  retiring: {
    major: number;
    lastRelease: string;
    removedAfter: string;
  }[];
};

export type SectionEnvelopeStatusValue =
  | 'ok'
  | 'unchanged'
  | 'unavailable'
  | 'not-applicable'
  | 'unsupported';

export type SectionEnvelopeWriter<SchemaId extends string, Data> =
  | {
      schema: SchemaId;
      status: 'ok';
      revision: string;
      observedAt: string;
      majors: SectionMajorsShape;
      data: Data;
    }
  | {
      schema: SchemaId;
      status: 'unchanged';
      revision: string;
      observedAt: string;
      majors: SectionMajorsShape;
    }
  | {
      status: 'unavailable';
      reason: SectionUnavailableReasonValue;
      detail: string;
      observedAt: string;
      majors?: SectionMajorsShape;
    }
  | {
      status: 'not-applicable';
      reason: SectionNotApplicableReasonValue;
      detail?: string;
      observedAt: string;
      majors?: SectionMajorsShape;
    }
  | {
      status: 'unsupported';
      reason?: SectionUnsupportedReasonValue;
      requestedMajors?: number[];
      majors?: SectionMajorsShape;
      observedAt: string;
    };

export type SectionEnvelopeReader<SchemaId extends string, Data> =
  | {
      schema: SchemaId;
      status: 'ok';
      revision: string;
      observedAt: string;
      majors: SectionMajorsShape;
      data: Data;
    }
  | {
      schema: SchemaId;
      status: 'unchanged';
      revision: string;
      observedAt: string;
      majors: SectionMajorsShape;
    }
  | {
      status: 'unavailable';
      reason: OpenEnumValue<SectionUnavailableReasonValue>;
      detail: string;
      observedAt: string;
      majors?: SectionMajorsShape;
    }
  | {
      status: 'not-applicable';
      reason: OpenEnumValue<SectionNotApplicableReasonValue>;
      detail?: string;
      observedAt: string;
      majors?: SectionMajorsShape;
    }
  | {
      status: 'unsupported';
      reason?: OpenEnumValue<SectionUnsupportedReasonValue>;
      requestedMajors?: number[];
      majors?: SectionMajorsShape;
      observedAt: string;
    };

export type UnknownSectionEnvelopeWriter = {
  status: 'unsupported';
  reason?: SectionUnsupportedReasonValue;
  requestedMajors?: number[];
  majors?: SectionMajorsShape;
  observedAt: string;
};

export type UnknownSectionEnvelopeReader = {
  status: 'unsupported';
  reason?: OpenEnumValue<SectionUnsupportedReasonValue>;
  requestedMajors?: number[];
  majors?: SectionMajorsShape;
  observedAt: string;
};

export type NodeSnapshotSectionsWriter = {
  node?: SectionEnvelopeWriter<'node/v1', NodeSectionDataWriter>;
  apps?: SectionEnvelopeWriter<'apps/v1', AppsSectionDataWriter>;
  releases?: SectionEnvelopeWriter<'releases/v1', ReleasesSectionDataWriter>;
  runs?: SectionEnvelopeWriter<'runs/v1', RunsSectionDataWriter>;
  memory?: SectionEnvelopeWriter<'memory/v1', MemorySectionDataWriter>;
  gate?: SectionEnvelopeWriter<'gate/v1', GateSectionDataWriter>;
  stands?: SectionEnvelopeWriter<'stands/v1', StandsSectionDataWriter>;
  trafficSwitch?: SectionEnvelopeWriter<
    'trafficSwitch/v1',
    TrafficSwitchSectionDataWriter
  >;
  scheduled?: SectionEnvelopeWriter<'scheduled/v1', ScheduledSectionDataWriter>;
  units?: SectionEnvelopeWriter<'units/v1', UnitsSectionDataWriter>;
  [section: string]:
    | SectionEnvelopeWriter<'node/v1', NodeSectionDataWriter>
    | SectionEnvelopeWriter<'apps/v1', AppsSectionDataWriter>
    | SectionEnvelopeWriter<'releases/v1', ReleasesSectionDataWriter>
    | SectionEnvelopeWriter<'runs/v1', RunsSectionDataWriter>
    | SectionEnvelopeWriter<'memory/v1', MemorySectionDataWriter>
    | SectionEnvelopeWriter<'gate/v1', GateSectionDataWriter>
    | SectionEnvelopeWriter<'stands/v1', StandsSectionDataWriter>
    | SectionEnvelopeWriter<'trafficSwitch/v1', TrafficSwitchSectionDataWriter>
    | SectionEnvelopeWriter<'scheduled/v1', ScheduledSectionDataWriter>
    | SectionEnvelopeWriter<'units/v1', UnitsSectionDataWriter>
    | UnknownSectionEnvelopeWriter
    | undefined;
};

export type NodeSnapshotSectionsReader = {
  node?: SectionEnvelopeReader<'node/v1', NodeSectionData>;
  apps?: SectionEnvelopeReader<'apps/v1', AppsSectionData>;
  releases?: SectionEnvelopeReader<'releases/v1', ReleasesSectionData>;
  runs?: SectionEnvelopeReader<'runs/v1', RunsSectionData>;
  memory?: SectionEnvelopeReader<'memory/v1', MemorySectionData>;
  gate?: SectionEnvelopeReader<'gate/v1', GateSectionData>;
  stands?: SectionEnvelopeReader<'stands/v1', StandsSectionData>;
  trafficSwitch?: SectionEnvelopeReader<'trafficSwitch/v1', TrafficSwitchSectionData>;
  scheduled?: SectionEnvelopeReader<'scheduled/v1', ScheduledSectionData>;
  units?: SectionEnvelopeReader<'units/v1', UnitsSectionData>;
  [section: string]:
    | SectionEnvelopeReader<'node/v1', NodeSectionData>
    | SectionEnvelopeReader<'apps/v1', AppsSectionData>
    | SectionEnvelopeReader<'releases/v1', ReleasesSectionData>
    | SectionEnvelopeReader<'runs/v1', RunsSectionData>
    | SectionEnvelopeReader<'memory/v1', MemorySectionData>
    | SectionEnvelopeReader<'gate/v1', GateSectionData>
    | SectionEnvelopeReader<'stands/v1', StandsSectionData>
    | SectionEnvelopeReader<'trafficSwitch/v1', TrafficSwitchSectionData>
    | SectionEnvelopeReader<'scheduled/v1', ScheduledSectionData>
    | SectionEnvelopeReader<'units/v1', UnitsSectionData>
    | UnknownSectionEnvelopeReader
    | { status: SectionEnvelopeStatusValue }
    | undefined;
};
