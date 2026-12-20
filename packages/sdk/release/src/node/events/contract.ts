import { z } from 'zod';
import {
  contractNonEmptyString,
  contractSha256Hex,
  contractString,
  contractUnknownRecord,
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
  contractPrimitive,
  openEnum,
  type ReaderOf,
  type WriterOf,
} from '../../contract/node-contract-shape.ts';
import { NODE_EVENT_CURSOR_PATTERN, NodeEventCursorSchema } from './cursor.ts';

export const NODE_EVENTS_READ = 'node-events-read';
export const NODE_EVENT_SCHEMA_ID = 'node-event/v1';
export const NODE_EVENT_PAGE_SCHEMA_ID = 'node-event-page/v1';
export const MAX_NODE_EVENTS_LIMIT = 500;
export const MAX_NODE_EVENTS_WAIT_MS = 25_000;

export const NodeEventCursorContract = contractPrimitive(NodeEventCursorSchema, {
  type: 'string',
  pattern: NODE_EVENT_CURSOR_PATTERN.source,
});

const NodeEventKindContract = openEnum([
  'app.started',
  'app.stopped',
  'app.failed',
  'app.restarted',
  /** Somebody asked to start, stop, restart or remove an application, and how it ended. */
  'app.control',
  'app.healthy',
  'app.unhealthy',
  'release.transition',
  'release.failed',
  'run.queued',
  'run.started',
  'run.finished',
  'memory.paused',
  'memory.resumed',
  'memory.drift',
  'stand.changed',
  'traffic-switch.changed',
  'gate.finished',
  'scheduled.finished',
  'node.capabilities',
  'section.revision',
]);
export const NodeEventKindSchema = NodeEventKindContract.reader;
export type NodeEventKind = ReaderOf<typeof NodeEventKindContract>;

const NodeEventSubjectKindContract = openEnum([
  'app',
  'deployment',
  'release',
  'run',
  'stand',
  'unit',
  'traffic-switch',
  'gate',
  'scheduled',
  'node',
]);
export const NodeEventSubjectKindSchema = NodeEventSubjectKindContract.reader;
export type NodeEventSubjectKind = ReaderOf<typeof NodeEventSubjectKindContract>;

const NodeEventRefOperationContract = openEnum([
  'host-app-failure-read',
  'node-release-observation-read',
  'node-release-receipt-read',
  'node-release-log-read',
  'node-release-live-log-read',
  'node-target-log-read',
  'node-route-logs-read',
  'node-snapshot-read',
]);

export const NodeEventRefContract = contractObject({
  operation: NodeEventRefOperationContract,
  input: contractUnknownRecord(),
});
export const NodeEventRefSchema: z.ZodType<NodeEventRef> = NodeEventRefContract.reader;
export type NodeEventRef = ReaderOf<typeof NodeEventRefContract>;

const NodeEventSubjectContract = contractObject({
  kind: NodeEventSubjectKindContract,
  id: contractNonEmptyString(256),
});

const NodeEventContractDef = contractObject(
  {
    schema: contractLiteral(NODE_EVENT_SCHEMA_ID),
    cursor: NodeEventCursorContract,
    occurredAt: contractUtcInstant(),
    section: contractNonEmptyString(64),
    kind: NodeEventKindContract,
    subject: NodeEventSubjectContract,
    sectionRevision: contractNullable(contractSha256Hex()),
    data: contractUnknownRecord(),
    ref: contractOptional(contractNullable(NodeEventRefContract)),
  },
  { title: NODE_EVENT_SCHEMA_ID },
);
export type NodeEventWriter = WriterOf<typeof NodeEventContractDef>;
export type NodeEvent = ReaderOf<typeof NodeEventContractDef>;
const NodeEventContract: ContractShape<
  z.ZodType<NodeEventWriter>,
  z.ZodType<NodeEvent>
> = NodeEventContractDef;
export const NodeEventWriterSchema: z.ZodType<NodeEventWriter> =
  NodeEventContractDef.writer;
export const NodeEventSchema: z.ZodType<NodeEvent> = NodeEventContractDef.reader;

const NodeEventGapReasonContract = openEnum([
  'retention',
  'epoch-changed',
  'journal-corrupt',
]);

const NodeEventGapContractDef = contractObject({
  reason: NodeEventGapReasonContract,
  oldestAvailable: contractNullable(NodeEventCursorContract),
  head: contractNullable(NodeEventCursorContract),
  detail: contractOptional(contractString({ max: 512 })),
});
export type NodeEventGap = ReaderOf<typeof NodeEventGapContractDef>;
export const NodeEventGapSchema: z.ZodType<NodeEventGap> = NodeEventGapContractDef.reader;

const NodeEventPageStatusContract = closedEnum(['events', 'idle', 'gap']);
export type NodeEventPageStatus = ReaderOf<typeof NodeEventPageStatusContract>;
export const NodeEventPageStatusSchema: z.ZodType<NodeEventPageStatus> =
  NodeEventPageStatusContract.reader;

const NodeEventPageContractDef = contractObject(
  {
    schema: contractLiteral(NODE_EVENT_PAGE_SCHEMA_ID),
    status: NodeEventPageStatusContract,
    events: contractArray(NodeEventContract),
    nextCursor: contractNullable(NodeEventCursorContract),
    head: contractNullable(NodeEventCursorContract),
    oldest: contractNullable(NodeEventCursorContract),
    gap: contractOptional(contractNullable(NodeEventGapContractDef)),
    ignoredFields: contractOptional(contractArray(contractNonEmptyString(128))),
  },
  { title: NODE_EVENT_PAGE_SCHEMA_ID },
);
export type NodeEventPageWriter = WriterOf<typeof NodeEventPageContractDef>;
export type NodeEventPage = ReaderOf<typeof NodeEventPageContractDef>;
export const NodeEventPageContract: ContractShape<
  z.ZodType<NodeEventPageWriter>,
  z.ZodType<NodeEventPage>
> = NodeEventPageContractDef;
export const NodeEventPageWriterSchema: z.ZodType<NodeEventPageWriter> =
  NodeEventPageContract.writer;
export const NodeEventPageSchema: z.ZodType<NodeEventPage> = NodeEventPageContract.reader;

export const NodeEventsReadInputSchema = z.strictObject({
  after: NodeEventCursorSchema.nullable().default(null),
  limit: z.number().int().min(1).max(MAX_NODE_EVENTS_LIMIT).default(100),
  waitMs: z.number().int().min(0).max(MAX_NODE_EVENTS_WAIT_MS).default(0),
  sections: z
    .array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]{0,63}$/))
    .max(32)
    .optional(),
});
export type NodeEventsReadInput = z.input<typeof NodeEventsReadInputSchema>;
export type NodeEventsReadParsedInput = z.infer<typeof NodeEventsReadInputSchema>;
