import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  ReleaseActorSchema,
  ReleaseAttemptNumberSchema,
} from '../../../src/release-actor.ts';
import { ReleaseAvailabilityEvidenceSchema } from '../../../src/release-availability.ts';
import {
  ReleaseMigrationsAuditSchema,
  ReleaseOperationCommandSchema,
  ReleaseTimingBreakdownSchema,
} from '../../../src/release-observability.ts';
import { sha256HexPure } from '../../../src/sha256-pure.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleasePlannedStagesSchema } from '../engine/planned-stages.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseStageTimingSchema,
} from '../engine/schema-core.ts';
import { NodeReleaseReceiptReadResultSchema } from '../node/observation/release-contract.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';
import {
  ReleaseVerifiedEventV4Schema,
  ReleaseVerifiedReceiptReferenceSchema,
} from './verified-release-event-contract.ts';
import { VerifiedReleaseReceiptReadResultSchema } from './verified-release-receipt-contract.ts';

const VerifiedEventCandidateSchema = z.strictObject({
  digest: Sha256HexSchema,
  reused: z.boolean(),
});

const ReleaseVerifiedEventV2PayloadSchema = z.strictObject({
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(2),
  command: ReleaseOperationCommandSchema.optional(),
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  receipt: ReleaseVerifiedReceiptReferenceSchema,
  previousSha: GitShaSchema.nullable(),
  candidate: VerifiedEventCandidateSchema,
  verifiedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  availability: ReleaseAvailabilityEvidenceSchema.optional(),
  processActivation: ProcessActivationEvidenceSchema.nullable().optional(),
  servingDigest: Sha256HexSchema.nullable().optional(),
  publication: RevisionPublicationReceiptContextSchema.nullable().optional(),
  releaseIntent: ReleaseIntentEvidenceSchema.optional(),
  releaseContent: ReleaseContentSchema.optional(),
});

const ReleaseVerifiedEventV3PayloadSchema = z.strictObject({
  productRelease: ProductPublicationSchema.optional(),
  schemaVersion: z.literal(3),
  command: ReleaseOperationCommandSchema.optional(),
  actor: ReleaseActorSchema.optional(),
  attemptNumber: ReleaseAttemptNumberSchema.optional(),
  migrations: ReleaseMigrationsAuditSchema.optional(),
  timing: ReleaseTimingBreakdownSchema.optional(),
  receipt: ReleaseVerifiedReceiptReferenceSchema,
  previousSha: GitShaSchema.nullable(),
  candidate: VerifiedEventCandidateSchema,
  verifiedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
  plannedStages: ReleasePlannedStagesSchema.nullable().default(null),
  stages: z.array(ReleaseStageTimingSchema),
  availability: ReleaseAvailabilityEvidenceSchema,
  processActivation: ProcessActivationEvidenceSchema.nullable(),
  servingDigest: Sha256HexSchema.nullable().default(null),
  publication: RevisionPublicationReceiptContextSchema.nullable().default(null),
  releaseIntent: ReleaseIntentEvidenceSchema.optional(),
  releaseContent: ReleaseContentSchema.optional(),
});

function validateOptionalEventContentIdentity(
  event: {
    sha: string;
    payload: {
      releaseContent?: z.infer<typeof ReleaseContentSchema>;
      productRelease?: z.infer<typeof ProductPublicationSchema>;
    };
  },
  context: z.RefinementCtx,
): void {
  if (!event.payload.releaseContent) return;
  try {
    assertReleaseContentIdentity(event.payload.releaseContent, {
      sha: event.sha,
      ...(event.payload.productRelease
        ? {
            unitId: event.payload.productRelease.release.unit.id,
            version: event.payload.productRelease.release.version,
          }
        : {}),
    });
  } catch (error) {
    context.addIssue({
      code: 'custom',
      path: ['payload', 'releaseContent'],
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export const ReleaseVerifiedEventV2Schema = z
  .strictObject({
    eventId: z.string().regex(/^release-verified-[0-9a-f]{64}$/),
    eventType: z.literal('release.verified/v2'),
    occurredAt: UtcInstantSchema,
    observation: ReleaseObservationIdentitySchema,
    invocationId: ReleaseInvocationIdSchema,
    attemptId: z.uuid(),
    sha: GitShaSchema,
    payload: ReleaseVerifiedEventV2PayloadSchema,
  })
  .superRefine(validateOptionalEventContentIdentity);
export type ReleaseVerifiedEventV2 = z.infer<typeof ReleaseVerifiedEventV2Schema>;

export const ReleaseVerifiedEventV3Schema = z
  .strictObject({
    eventId: z.string().regex(/^release-verified-[0-9a-f]{64}$/),
    eventType: z.literal('release.verified/v3'),
    occurredAt: UtcInstantSchema,
    observation: ReleaseObservationIdentitySchema,
    invocationId: ReleaseInvocationIdSchema,
    attemptId: z.uuid(),
    sha: GitShaSchema,
    payload: ReleaseVerifiedEventV3PayloadSchema,
  })
  .superRefine(validateOptionalEventContentIdentity);
export type ReleaseVerifiedEventV3 = z.infer<typeof ReleaseVerifiedEventV3Schema>;

export const ReleaseVerifiedEventAnySchema = z.discriminatedUnion('eventType', [
  ReleaseVerifiedEventV2Schema,
  ReleaseVerifiedEventV3Schema,
  ReleaseVerifiedEventV4Schema,
]);
export type ReleaseVerifiedEventAny = z.infer<typeof ReleaseVerifiedEventAnySchema>;

export const ReleaseReceiptEvidenceRefusalCodeSchema = z.enum([
  'receipt-digest-mismatch',
  'receipt-invalid-json',
  'receipt-evidence-mismatch',
  'intent-evidence-mismatch',
  'content-evidence-mismatch',
]);
export type ReleaseReceiptEvidenceRefusalCode = z.infer<
  typeof ReleaseReceiptEvidenceRefusalCodeSchema
>;

export const ReleaseReceiptEvidenceVerdictSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('proved'),
    receiptSha256: Sha256HexSchema,
    attemptId: z.uuid(),
    eventType: z.enum([
      'release.verified/v2',
      'release.verified/v3',
      'release.verified/v4',
    ]),
    receiptSchemaVersion: z.literal(3),
  }),
  z.strictObject({
    status: z.literal('refused'),
    code: ReleaseReceiptEvidenceRefusalCodeSchema,
    field: z.string().min(1),
    reason: z.string().min(1),
  }),
]);
export type ReleaseReceiptEvidenceVerdict = z.infer<
  typeof ReleaseReceiptEvidenceVerdictSchema
>;

export interface VerifyReleaseReceiptEvidenceInput {
  event: unknown;
  receipt: unknown;
}

interface ExtractedReceiptEnvelope {
  bytes: Uint8Array;
  text: string | null;
  envelopeSha256?: string;
  envelopeAttemptId?: string;
  envelopeReceiptSchemaVersion?: number;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function refused(
  code: ReleaseReceiptEvidenceRefusalCode,
  field: string,
  reason: string,
): ReleaseReceiptEvidenceVerdict {
  return { status: 'refused', code, field, reason };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type ParseStep<T> =
  | { ok: true; value: T }
  | { ok: false; verdict: ReleaseReceiptEvidenceVerdict };

function extractReceiptEnvelope(
  event: ReleaseVerifiedEventAny,
  receipt: unknown,
): ParseStep<ExtractedReceiptEnvelope> {
  if (typeof receipt === 'string') {
    return { ok: true, value: { bytes: utf8Encoder.encode(receipt), text: receipt } };
  }
  if (receipt instanceof Uint8Array) {
    return { ok: true, value: { bytes: receipt, text: null } };
  }
  if (!isPlainRecord(receipt)) {
    return {
      ok: false,
      verdict: refused(
        'receipt-evidence-mismatch',
        'receipt',
        'Receipt must be UTF-8 text, Uint8Array, VerifiedReleaseReceiptReadResult, or NodeReleaseReceiptReadResult',
      ),
    };
  }
  let inner: unknown = receipt;
  if (receipt.schema === 'node-release-receipt-read/v1') {
    const parsedNode = NodeReleaseReceiptReadResultSchema.safeParse(receipt);
    if (!parsedNode.success) {
      return {
        ok: false,
        verdict: refused(
          'receipt-evidence-mismatch',
          'receipt',
          'Invalid node release receipt read envelope',
        ),
      };
    }
    if (parsedNode.data.status !== 'resolved') {
      return {
        ok: false,
        verdict: refused(
          'receipt-evidence-mismatch',
          'receipt.status',
          `Node receipt read envelope status is ${parsedNode.data.status}, expected resolved`,
        ),
      };
    }
    if (canonicalJson(parsedNode.data.identity) !== canonicalJson(event.observation)) {
      return {
        ok: false,
        verdict: refused(
          'receipt-evidence-mismatch',
          'receipt.identity',
          'Node receipt envelope identity does not match verified event observation',
        ),
      };
    }
    inner = parsedNode.data.result;
  }
  const parsedRead = VerifiedReleaseReceiptReadResultSchema.safeParse(inner);
  if (!parsedRead.success) {
    return {
      ok: false,
      verdict: refused(
        'receipt-evidence-mismatch',
        'receipt',
        'Invalid verified release receipt read envelope',
      ),
    };
  }
  if (parsedRead.data.status !== 'ok') {
    return {
      ok: false,
      verdict: refused(
        'receipt-evidence-mismatch',
        'receipt.status',
        `Verified receipt read result status is ${parsedRead.data.status}, expected ok`,
      ),
    };
  }
  return {
    ok: true,
    value: {
      bytes: utf8Encoder.encode(parsedRead.data.bytes),
      text: parsedRead.data.bytes,
      envelopeSha256: parsedRead.data.sha256,
      envelopeAttemptId: parsedRead.data.attemptId,
      envelopeReceiptSchemaVersion: parsedRead.data.receiptSchemaVersion,
    },
  };
}

function parseReceiptObject(
  envelope: ExtractedReceiptEnvelope,
): ParseStep<Record<string, unknown>> {
  let text = envelope.text;
  if (text === null) {
    try {
      text = utf8Decoder.decode(envelope.bytes);
    } catch {
      return {
        ok: false,
        verdict: refused(
          'receipt-invalid-json',
          'receipt',
          'Receipt bytes are not valid UTF-8',
        ),
      };
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      verdict: refused(
        'receipt-invalid-json',
        'receipt',
        `Receipt is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      verdict: refused(
        'receipt-invalid-json',
        'receipt',
        'Receipt JSON must be a plain object',
      ),
    };
  }
  return { ok: true, value: parsed };
}

function verifyParsedReceiptFields(
  event: ReleaseVerifiedEventAny,
  envelope: ExtractedReceiptEnvelope,
  actualSha256: string,
  receipt: Record<string, unknown>,
): ReleaseReceiptEvidenceVerdict {
  if (
    envelope.envelopeAttemptId !== undefined &&
    envelope.envelopeAttemptId !== event.attemptId
  ) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.attemptId',
      'Receipt envelope attemptId does not match verified event attemptId',
    );
  }
  if (
    envelope.envelopeReceiptSchemaVersion !== undefined &&
    envelope.envelopeReceiptSchemaVersion !== 3
  ) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.receiptSchemaVersion',
      'Receipt envelope schema version must be 3',
    );
  }
  if (receipt.schemaVersion !== 3) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.schemaVersion',
      'Receipt schemaVersion must be 3',
    );
  }
  if (receipt.status !== 'verified') {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.status',
      'Receipt status must be verified',
    );
  }
  if (receipt.attemptId !== event.attemptId) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.attemptId',
      'Receipt attemptId does not match verified event attemptId',
    );
  }
  if (receipt.sha !== event.sha) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.sha',
      'Receipt sha does not match verified event sha',
    );
  }
  if (receipt.invocationId !== event.invocationId) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.invocationId',
      'Receipt invocationId does not match verified event invocationId',
    );
  }
  const observation = ReleaseObservationIdentitySchema.safeParse(receipt.observation);
  if (
    !observation.success ||
    canonicalJson(observation.data) !== canonicalJson(event.observation)
  ) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.observation',
      'Receipt observation identity does not match verified event observation',
    );
  }
  if (receipt.verifiedAt !== event.payload.verifiedAt) {
    return refused(
      'receipt-evidence-mismatch',
      'receipt.verifiedAt',
      'Receipt verifiedAt does not match verified event payload verifiedAt',
    );
  }
  if (event.payload.servingDigest !== undefined) {
    const receiptServingDigest =
      receipt.servingDigest === undefined ? null : receipt.servingDigest;
    if (
      (receiptServingDigest !== null && typeof receiptServingDigest !== 'string') ||
      receiptServingDigest !== event.payload.servingDigest
    ) {
      return refused(
        'receipt-evidence-mismatch',
        'receipt.servingDigest',
        'Receipt servingDigest does not match verified event payload servingDigest',
      );
    }
  }
  if (event.payload.publication !== undefined) {
    const receiptPublication =
      receipt.publication === undefined ? null : receipt.publication;
    const parsedPublication =
      RevisionPublicationReceiptContextSchema.nullable().safeParse(receiptPublication);
    if (
      !parsedPublication.success ||
      canonicalJson(parsedPublication.data) !== canonicalJson(event.payload.publication)
    ) {
      return refused(
        'receipt-evidence-mismatch',
        'receipt.publication',
        'Receipt publication context does not match verified event payload publication',
      );
    }
  }
  if (event.payload.releaseIntent !== undefined) {
    const rawIntent =
      receipt.releaseIntent === undefined
        ? { status: 'not-provided' }
        : receipt.releaseIntent;
    const parsedIntent = ReleaseIntentEvidenceSchema.safeParse(rawIntent);
    if (
      !parsedIntent.success ||
      canonicalJson(parsedIntent.data) !== canonicalJson(event.payload.releaseIntent)
    ) {
      return refused(
        'intent-evidence-mismatch',
        'receipt.releaseIntent',
        'Receipt releaseIntent does not match verified event payload releaseIntent',
      );
    }
  }
  if (event.payload.releaseContent !== undefined) {
    const parsedContent = ReleaseContentSchema.safeParse(receipt.releaseContent);
    if (!parsedContent.success) {
      return refused(
        'content-evidence-mismatch',
        'receipt.releaseContent',
        'Receipt releaseContent is missing or invalid',
      );
    }
    try {
      assertReleaseContentIdentity(parsedContent.data, {
        sha: event.sha,
        ...(event.payload.productRelease
          ? {
              unitId: event.payload.productRelease.release.unit.id,
              version: event.payload.productRelease.release.version,
            }
          : {}),
      });
    } catch (error) {
      return refused(
        'content-evidence-mismatch',
        'receipt.releaseContent',
        error instanceof Error ? error.message : String(error),
      );
    }
    if (
      canonicalJson(parsedContent.data) !== canonicalJson(event.payload.releaseContent)
    ) {
      return refused(
        'content-evidence-mismatch',
        'receipt.releaseContent',
        'Receipt releaseContent does not match verified event payload releaseContent',
      );
    }
  }
  return {
    status: 'proved',
    receiptSha256: actualSha256,
    attemptId: event.attemptId,
    eventType: event.eventType,
    receiptSchemaVersion: 3,
  };
}

function prepareVerification(
  input: VerifyReleaseReceiptEvidenceInput,
): ParseStep<{ event: ReleaseVerifiedEventAny; envelope: ExtractedReceiptEnvelope }> {
  const parsedEvent = ReleaseVerifiedEventAnySchema.safeParse(input.event);
  if (!parsedEvent.success) {
    return {
      ok: false,
      verdict: refused(
        'receipt-evidence-mismatch',
        'event',
        'Verified release event does not match v2, v3, or v4 schema',
      ),
    };
  }
  const event = parsedEvent.data;
  if (event.attemptId !== event.payload.receipt.attemptId) {
    return {
      ok: false,
      verdict: refused(
        'receipt-evidence-mismatch',
        'payload.receipt.attemptId',
        'Verified event attemptId does not match payload receipt reference attemptId',
      ),
    };
  }
  const envelope = extractReceiptEnvelope(event, input.receipt);
  if (!envelope.ok) return envelope;
  return { ok: true, value: { event, envelope: envelope.value } };
}

function finalizeVerification(
  event: ReleaseVerifiedEventAny,
  envelope: ExtractedReceiptEnvelope,
  actualSha256: string,
): ReleaseReceiptEvidenceVerdict {
  if (envelope.envelopeSha256 !== undefined && actualSha256 !== envelope.envelopeSha256) {
    return refused(
      'receipt-digest-mismatch',
      'receipt.sha256',
      'Receipt bytes SHA-256 does not match receipt envelope sha256',
    );
  }
  if (actualSha256 !== event.payload.receipt.sha256) {
    return refused(
      'receipt-digest-mismatch',
      'payload.receipt.sha256',
      'Receipt bytes SHA-256 does not match verified event receipt reference',
    );
  }
  const receiptObject = parseReceiptObject(envelope);
  if (!receiptObject.ok) return receiptObject.verdict;
  return verifyParsedReceiptFields(event, envelope, actualSha256, receiptObject.value);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

async function webSha256Hex(bytes: Uint8Array): Promise<string> {
  const cryptoValue: unknown = Reflect.get(globalThis, 'crypto');
  if (typeof cryptoValue !== 'object' || cryptoValue === null) {
    return sha256HexPure(bytes);
  }
  const subtleValue: unknown = Reflect.get(cryptoValue, 'subtle');
  if (typeof subtleValue !== 'object' || subtleValue === null) {
    return sha256HexPure(bytes);
  }
  const digestFn: unknown = Reflect.get(subtleValue, 'digest');
  if (typeof digestFn !== 'function') {
    return sha256HexPure(bytes);
  }
  const buffer: unknown = await Reflect.apply(digestFn, subtleValue, [
    'SHA-256',
    new Uint8Array(bytes),
  ]);
  if (!(buffer instanceof ArrayBuffer)) {
    return sha256HexPure(bytes);
  }
  return bytesToHex(new Uint8Array(buffer));
}

/** Synchronously proves that a verified release event (v2/v3/v4) matches its raw receipt bytes. */
export function verifyReleaseReceiptEvidence(
  input: VerifyReleaseReceiptEvidenceInput,
): ReleaseReceiptEvidenceVerdict {
  const prepared = prepareVerification(input);
  if (!prepared.ok) return prepared.verdict;
  return finalizeVerification(
    prepared.value.event,
    prepared.value.envelope,
    sha256HexPure(prepared.value.envelope.bytes),
  );
}

/** Asynchronously proves a verified release event against receipt bytes using WebCrypto SHA-256 when available. */
export async function verifyReleaseReceiptEvidenceWeb(
  input: VerifyReleaseReceiptEvidenceInput,
): Promise<ReleaseReceiptEvidenceVerdict> {
  const prepared = prepareVerification(input);
  if (!prepared.ok) return prepared.verdict;
  const digestHex = await webSha256Hex(prepared.value.envelope.bytes);
  return finalizeVerification(prepared.value.event, prepared.value.envelope, digestHex);
}
