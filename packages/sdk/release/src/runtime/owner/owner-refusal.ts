import { z } from 'zod';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import type { Operation } from '../wire/owner-wire-transport.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from './owner-descriptor.ts';

/**
 * A refusal the node itself produced, in the node's own words.
 *
 * The client used to throw `runtime-owner-<operation>-failed:<status>` and drop
 * the body, so a consumer had to match a regular expression to learn anything
 * and still could not tell a refusal from its own breakage: a restart preview of
 * a definition that does not exist reached a person as
 * `INTERNAL_SERVER_ERROR: Internal server error`. The status stays — it is how
 * the node answered — but the reason travels beside it, structured, and a
 * refusal is a different class from a transport failure so a consumer can
 * separate "the node said no" from "the call never got there".
 */
export class RuntimeOwnerRefusalError extends Error {
  readonly kind = 'runtime-owner-refusal';
  readonly operation: string;
  readonly status: number;
  /** The declared outcome when the body carried one, else `null`. */
  readonly outcome: string | null;
  /** The owner's reason, or the body it sent instead. */
  readonly reason: string | null;

  constructor(input: {
    operation: string;
    status: number;
    outcome: string | null;
    reason: string | null;
  }) {
    super(
      `runtime-owner-${input.operation}-refused:${input.status}${
        input.outcome === null ? '' : ` ${input.outcome}`
      }${input.reason === null ? '' : ` (${input.reason})`}`,
    );
    this.name = 'RuntimeOwnerRefusalError';
    this.operation = input.operation;
    this.status = input.status;
    this.outcome = input.outcome;
    this.reason = input.reason;
  }
}

const MAX_REFUSAL_BODY_BYTES = 4_096;

/**
 * The shapes a refusal body is known to use, read without insisting on any.
 *
 * Unknown keys are kept out of the way rather than refused: the point is to
 * report what the node said, and a body this does not recognise still travels
 * whole as the reason.
 */
const RefusalBodySchema = z.looseObject({
  status: z.string().min(1).max(128).optional(),
  outcome: z.string().min(1).max(128).optional(),
  code: z.string().min(1).max(128).optional(),
  reason: z.string().min(1).max(2_048).optional(),
  message: z.string().min(1).max(2_048).optional(),
  detail: z.string().min(1).max(2_048).optional(),
});

/** What the node said, without inventing an outcome it did not name. */
export async function describeRefusal(
  operation: Operation,
  response: Response,
): Promise<RuntimeOwnerRefusalError> {
  let body: string | null = null;
  try {
    body = (await response.text()).slice(0, MAX_REFUSAL_BODY_BYTES);
  } catch {
    body = null;
  }
  let outcome: string | null = null;
  let reason: string | null = body === null || body === '' ? null : body;
  if (body !== null && body !== '') {
    /* A body that is not JSON is still the node's own words: it stays the reason. */
    const decoded = RefusalBodySchema.safeParse(parseJsonOrNull(body));
    if (decoded.success) {
      outcome = decoded.data.status ?? decoded.data.outcome ?? decoded.data.code ?? null;
      reason =
        decoded.data.reason ?? decoded.data.message ?? decoded.data.detail ?? reason;
    }
  }
  return new RuntimeOwnerRefusalError({
    operation,
    status: response.status,
    outcome,
    reason,
  });
}

export function requireRuntimeOwnerDescriptorOperation(
  operation: Operation,
  operations: typeof RUNTIME_OWNER_DESCRIPTOR.operations = RUNTIME_OWNER_DESCRIPTOR.operations,
): (typeof RUNTIME_OWNER_DESCRIPTOR.operations)[number] {
  const declared = operations.find((entry) => entry.id === operation);
  if (!declared) throw new Error(`runtime-owner-operation-undeclared:${operation}`);
  return declared;
}
