import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { sha256HexPure } from '../../../src/sha256-pure.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { RevisionPublicationReceiptContextSchema } from '../node/revision/revision-contract.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
} from './content-contract.ts';
import { ReleaseIntentEvidenceSchema } from './intent-evidence.ts';
import {
  type ExtractedReceiptEnvelope,
  parseReceiptObject,
  refused,
} from './receipt-envelope.ts';
import type {
  ReleaseReceiptEvidenceVerdict,
  ReleaseVerifiedEventAny,
} from './receipt-evidence-verification.ts';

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

export function finalizeVerification(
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

export async function webSha256Hex(bytes: Uint8Array): Promise<string> {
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
