import { z } from 'zod';
import { sha256HexPure } from '../../../src/sha256-pure.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import {
  type ExtractedReceiptEnvelope,
  extractReceiptEnvelope,
  type ParseStep,
  refused,
} from './receipt-envelope.ts';
import {
  ReleaseVerifiedEventV2PayloadSchema,
  ReleaseVerifiedEventV3PayloadSchema,
  validateOptionalEventContentIdentity,
} from './receipt-event-payloads.ts';
import { finalizeVerification, webSha256Hex } from './receipt-fields.ts';
import { ReleaseVerifiedEventV4Schema } from './verified-release-event-contract.ts';

export const ReleaseVerifiedEventV2Schema = z
  .object({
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
  .object({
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
  z.object({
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
  z.object({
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
