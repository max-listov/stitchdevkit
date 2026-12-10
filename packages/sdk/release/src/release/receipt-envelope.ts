import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { NodeReleaseReceiptReadResultSchema } from '../node/observation/release-contract.ts';
import type {
  ReleaseReceiptEvidenceRefusalCode,
  ReleaseReceiptEvidenceVerdict,
  ReleaseVerifiedEventAny,
} from './receipt-evidence-verification.ts';
import { VerifiedReleaseReceiptReadResultSchema } from './verified-release-receipt-contract.ts';

export interface ExtractedReceiptEnvelope {
  bytes: Uint8Array;
  text: string | null;
  envelopeSha256?: string;
  envelopeAttemptId?: string;
  envelopeReceiptSchemaVersion?: number;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function refused(
  code: ReleaseReceiptEvidenceRefusalCode,
  field: string,
  reason: string,
): ReleaseReceiptEvidenceVerdict {
  return { status: 'refused', code, field, reason };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export type ParseStep<T> =
  | { ok: true; value: T }
  | { ok: false; verdict: ReleaseReceiptEvidenceVerdict };

export function extractReceiptEnvelope(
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

export function parseReceiptObject(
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
