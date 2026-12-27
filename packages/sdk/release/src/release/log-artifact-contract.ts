import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { BuildAdmissionContextSchema } from '../build/build-admission-contract.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { CommandDiagnosticSchema } from '../engine/command-diagnostic.ts';
import { ReleaseStageSchema } from '../engine/schema-core.ts';
import {
  MAX_RELEASE_LOG_SLICE_BYTES,
  MAX_RELEASE_LOG_SLICE_LINES,
} from '../node/read/read-inputs.ts';

/** The stage log of one attempt, by the name every writer and reader of it uses. */
export function attemptLogFileName(sha: string, attemptId: string): string {
  return `${sha}-${attemptId}.log.jsonl`;
}

export const MAX_RELEASE_LOG_ARTIFACT_BYTES = 524_288;
export const RELEASE_LOG_RETENTION_DAYS = 30;

const ArtifactIdSchema = z.string().regex(/^release-log-[0-9a-f]{64}$/);
const LineCursorSchema = z.string().regex(/^v1-[0-9]{20}$/);

export const StageLogEntrySchema = z.object({
  timestamp: UtcInstantSchema,
  type: z.enum([
    'stage-start',
    'stage-finish',
    'command-start',
    'command-finish',
    'output',
    'evidence',
    'failure',
  ]),
  stage: z.string().min(1).nullable(),
  text: z.string(),
  hidden: z.boolean(),
  commandId: z.uuid().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  waitMs: z.number().int().nonnegative().optional(),
  buildAdmission: BuildAdmissionContextSchema.optional(),
  exitCode: z.number().int().nullable().optional(),
  /** Bounded redacted command tail, independent of the shared stage-output prefix. */
  diagnostic: CommandDiagnosticSchema.optional(),
  /** Historical entries predate stream preservation and are honestly combined. */
  stream: z.enum(['engine', 'stdout', 'stderr', 'combined']).default('combined'),
  /** Bounded output fragment, or explicitly marked truncation of structural text. */
  fragment: z.boolean().default(false),
  /**
   * The sentence the engine printed for this evidence to whoever watched the release
   * (`recordEngineEvidence`). Only such an entry reaches an operator who watches the release from
   * another machine; evidence without it is a record for readers of the log.
   */
  said: z.string().optional(),
});
export type StageLogEntry = z.infer<typeof StageLogEntrySchema>;

/** Characters of a step's name in its record; a longer name is cut to them when it is written. */
export const STAGE_STEP_NAME_MAX = 200;

/**
 * A named step of the engine's work, as an `evidence` entry of the stage log carries it: an existing
 * entry type, so a reader of another DevKit version reads it as the evidence it already knows, and
 * the node's observer hands it to the operator as a step. Read leniently, so a field a later
 * writer adds does not hide the step.
 */
export const StageStepRecordSchema = z.object({
  schema: z.literal('stage-step/v1'),
  step: z.string().min(1).max(STAGE_STEP_NAME_MAX),
  phase: z.enum(['start', 'finish']),
  durationMs: z.number().int().nonnegative().optional(),
  /** How the step ended: written with its finish. */
  outcome: z.enum(['passed', 'failed']).optional(),
  /** The step ran while a maintenance window held the service down. */
  outage: z.boolean(),
});
export type StageStepRecord = z.infer<typeof StageStepRecordSchema>;

const ReleaseLogArtifactIdentitySchema = z.object({
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  sha: GitShaSchema,
  stage: ReleaseStageSchema,
  transitionOrdinal: z.number().int().positive(),
});

export const ReleaseLogArtifactReferenceSchema = ReleaseLogArtifactIdentitySchema.extend({
  schemaVersion: z.literal(1),
  artifactId: ArtifactIdSchema,
  sha256: Sha256HexSchema,
  byteOffset: z.number().int().nonnegative(),
  byteLength: z.number().int().positive(),
  lineCount: z.number().int().positive(),
  sourceBytes: z.number().int().positive(),
  truncated: z.boolean(),
  capturedAt: UtcInstantSchema,
  retentionDays: z.literal(RELEASE_LOG_RETENTION_DAYS),
}).superRefine((reference, context) => {
  if (reference.sourceBytes < reference.byteLength) {
    context.addIssue({
      code: 'custom',
      path: ['sourceBytes'],
      message: 'log artifact sourceBytes cannot be smaller than byteLength',
    });
  }
});
export type ReleaseLogArtifactReference = z.infer<
  typeof ReleaseLogArtifactReferenceSchema
>;

export const ReleaseLogArtifactEvidenceSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('available'),
    reference: ReleaseLogArtifactReferenceSchema,
  }),
  ReleaseLogArtifactIdentitySchema.extend({
    status: z.literal('capture-failed'),
    reason: z.enum([
      'redaction-source-unavailable',
      'storage-unavailable',
      'artifact-oversized',
    ]),
    observedAt: UtcInstantSchema,
  }),
]);
export type ReleaseLogArtifactEvidence = z.infer<typeof ReleaseLogArtifactEvidenceSchema>;

export const ReleaseLogArtifactReadInputSchema = z.strictObject({
  cursor: z.string().regex(/^v1-[0-9]{20}$/),
  sha256: Sha256HexSchema,
  attemptId: z.uuid(),
  afterLine: LineCursorSchema.nullable().default(null),
  maxBytes: z.number().int().min(256).max(MAX_RELEASE_LOG_SLICE_BYTES).default(32_768),
  maxLines: z.number().int().min(1).max(MAX_RELEASE_LOG_SLICE_LINES).default(100),
});
export type ReleaseLogArtifactReadInput = z.input<
  typeof ReleaseLogArtifactReadInputSchema
>;

export const ReleaseLogArtifactSliceSchema = ReleaseLogArtifactIdentitySchema.extend({
  status: z.literal('ok'),
  schemaVersion: z.literal(1),
  artifactType: z.literal('release-log'),
  artifactId: ArtifactIdSchema,
  sha256: Sha256HexSchema,
  lifecycleCursor: LineCursorSchema,
  byteOffset: z.number().int().nonnegative(),
  byteLength: z.number().int().positive(),
  lineCount: z.number().int().positive(),
  sourceBytes: z.number().int().positive(),
  truncated: z.boolean(),
  capturedAt: UtcInstantSchema,
  retentionDays: z.literal(RELEASE_LOG_RETENTION_DAYS),
  entries: z.array(StageLogEntrySchema),
  returnedBytes: z.number().int().nonnegative(),
  nextCursor: LineCursorSchema.nullable(),
});

export const ReleaseLogArtifactReadResultSchema = z.discriminatedUnion('status', [
  ReleaseLogArtifactSliceSchema,
  z.object({ status: z.literal('unknown-reference') }),
  z.object({ status: z.literal('expired-retention') }),
  z.object({ status: z.literal('corrupt-event') }),
  z.object({ status: z.literal('corrupt-artifact') }),
  z.object({ status: z.literal('identity-mismatch') }),
  z.object({
    status: z.literal('digest-mismatch'),
    expectedSha256: Sha256HexSchema,
    actualSha256: Sha256HexSchema,
  }),
  z.object({
    status: z.literal('oversized'),
    maxBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('invalid-cursor'),
    lineCount: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('slice-too-small'),
    maxBytes: z.number().int().positive(),
    minimumBytes: z.number().int().positive(),
  }),
]);
export type ReleaseLogArtifactReadResult = z.infer<
  typeof ReleaseLogArtifactReadResultSchema
>;

export type ReleaseLogArtifactReader = (
  input: ReleaseLogArtifactReadInput,
) => Promise<ReleaseLogArtifactReadResult>;

export type ReleaseLogArtifactSlice = z.infer<typeof ReleaseLogArtifactSliceSchema>;
