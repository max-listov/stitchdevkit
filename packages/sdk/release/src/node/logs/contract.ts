import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  contractBoolean,
  contractInt,
  contractNonEmptyString,
  contractNonNegInt,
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
  contractPrimitive,
  openEnum,
  type ReaderOf,
  type WriterOf,
} from '../../contract/node-contract-shape.ts';
import { isValidLogSinceQuery } from '../../host-apps/log-query.ts';
import {
  NodeTargetLogCursorSchema,
  TARGET_LOG_CURSOR_PATTERN,
} from './target-log-cursor.ts';

export const NODE_TARGET_LOG_READ = 'node-target-log-read';
export const NODE_TARGET_LOG_PAGE_SCHEMA_ID = 'node-target-log-page/v1';
export const MAX_TARGET_LOG_LINES = 1_000;
export const MAX_TARGET_LOG_BYTES = 1_048_576;
export const DEFAULT_TARGET_LOG_BYTES = 262_144;
export const MAX_TARGET_LOG_WAIT_MS = 25_000;

export const NodeTargetLogCursorContract = contractPrimitive(NodeTargetLogCursorSchema, {
  type: 'string',
  pattern: TARGET_LOG_CURSOR_PATTERN.source,
});

export const NodeTargetLogStreamContract = openEnum([
  'stdout',
  'stderr',
  'journal',
  'unknown',
]);

export const NodeTargetLogLineContract = contractObject({
  cursor: NodeTargetLogCursorContract,
  at: contractNullable(contractUtcInstant()),
  stream: NodeTargetLogStreamContract,
  priority: contractNullable(contractInt({ min: 0, max: 7 })),
  pid: contractNullable(contractNonNegInt()),
  message: contractString(),
  truncated: contractBoolean(),
});
export const NodeTargetLogLineSchema = NodeTargetLogLineContract.reader;
export type NodeTargetLogLine = ReaderOf<typeof NodeTargetLogLineContract>;

export const NodeTargetLogGapReasonContract = openEnum([
  'journal-rotated',
  'cursor-lost',
  'unit-rebound',
]);

const NodeTargetLogGapContractDef = contractObject({
  reason: NodeTargetLogGapReasonContract,
  detail: contractOptional(contractString({ max: 512 })),
});
export type NodeTargetLogGap = ReaderOf<typeof NodeTargetLogGapContractDef>;
export const NodeTargetLogGapSchema: z.ZodType<NodeTargetLogGap> =
  NodeTargetLogGapContractDef.reader;

const NodeTargetLogPageStatusContract = closedEnum(['lines', 'idle', 'gap', 'not-found']);
export type NodeTargetLogPageStatus = ReaderOf<typeof NodeTargetLogPageStatusContract>;
export const NodeTargetLogPageStatusSchema: z.ZodType<NodeTargetLogPageStatus> =
  NodeTargetLogPageStatusContract.reader;

const NodeTargetLogPageContractDef = contractObject(
  {
    schema: contractLiteral(NODE_TARGET_LOG_PAGE_SCHEMA_ID),
    status: NodeTargetLogPageStatusContract,
    unit: contractNullable(contractNonEmptyString(256)),
    namespace: contractNullable(contractNonEmptyString(128)),
    lines: contractArray(NodeTargetLogLineContract),
    olderCursor: contractNullable(NodeTargetLogCursorContract),
    newerCursor: contractNullable(NodeTargetLogCursorContract),
    returnedBytes: contractNonNegInt(),
    omittedBytes: contractNonNegInt(),
    gap: contractOptional(contractNullable(NodeTargetLogGapContractDef)),
    ignoredFields: contractOptional(contractArray(contractNonEmptyString(128))),
  },
  { title: NODE_TARGET_LOG_PAGE_SCHEMA_ID },
);
export type NodeTargetLogPageWriter = WriterOf<typeof NodeTargetLogPageContractDef>;
export type NodeTargetLogPage = ReaderOf<typeof NodeTargetLogPageContractDef>;
export const NodeTargetLogPageContract: ContractShape<
  z.ZodType<NodeTargetLogPageWriter>,
  z.ZodType<NodeTargetLogPage>
> = NodeTargetLogPageContractDef;
export const NodeTargetLogPageWriterSchema: z.ZodType<NodeTargetLogPageWriter> =
  NodeTargetLogPageContract.writer;
export const NodeTargetLogPageSchema: z.ZodType<NodeTargetLogPage> =
  NodeTargetLogPageContract.reader;

export const NodeTargetLogSelectorSchema = z.union([
  z.strictObject({
    deployment: z.strictObject({
      projectId: z.string().min(1).max(128),
      deploymentId: z.string().min(1).max(128),
      environment: z.string().min(1).max(64),
    }),
    role: z.string().min(1).max(128),
  }),
  z.strictObject({
    unit: z.string().min(1).max(256),
  }),
  z.strictObject({
    selector: z.string().min(1).max(384),
  }),
]);
export type NodeTargetLogSelector = z.infer<typeof NodeTargetLogSelectorSchema>;

export const NodeTargetLogFromSchema = z.union([
  z.literal('tail'),
  z.literal('head'),
  UtcInstantSchema,
]);
export type NodeTargetLogFrom = z.infer<typeof NodeTargetLogFromSchema>;

export const NodeTargetLogReadInputBaseSchema = z.strictObject({
  target: NodeTargetLogSelectorSchema,
  cursor: NodeTargetLogCursorSchema.optional(),
  from: NodeTargetLogFromSchema.optional(),
  since: z
    .string()
    .min(1)
    .max(128)
    .refine(isValidLogSinceQuery, {
      message:
        'Expected ISO-8601 timestamp with timezone (e.g. 2026-12-11T12:00:00Z) or compact duration (e.g. 30s, 15m, 1h, 2d).',
    })
    .optional(),
  match: z.string().min(1).max(512).optional(),
  direction: z.enum(['older', 'newer']).default('older'),
  limit: z.number().int().min(1).max(MAX_TARGET_LOG_LINES).default(200),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(MAX_TARGET_LOG_BYTES)
    .default(DEFAULT_TARGET_LOG_BYTES),
  waitMs: z.number().int().min(0).max(MAX_TARGET_LOG_WAIT_MS).default(0),
});

export const NodeTargetLogReadInputSchema = NodeTargetLogReadInputBaseSchema.refine(
  (value) => !(value.cursor !== undefined && value.from !== undefined),
  { message: 'cursor and from are mutually exclusive' },
);
export type NodeTargetLogReadInput = z.input<typeof NodeTargetLogReadInputSchema>;
export type NodeTargetLogReadParsedInput = z.infer<typeof NodeTargetLogReadInputSchema>;
