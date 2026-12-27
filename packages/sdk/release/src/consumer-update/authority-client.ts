import { createServiceFetch, type WireClient } from '@stitchwire/client';
import { z } from 'zod';
import {
  type ConsumerUpdateAdmissionRequest,
  ConsumerUpdateAdmissionRequestSchema,
  ConsumerUpdateAdmissionResponseSchema,
} from '../../../src/consumer-update/owner-contract.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR } from './authority-descriptor.ts';

export function createConsumerUpdateAuthorityClient(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
}) {
  const baseUrl = 'http://example.invalid';
  return {
    issue: async (request: ConsumerUpdateAdmissionRequest, signal?: AbortSignal) => {
      /* The call's trace, which the issuer's own log names beside a failure it did not expect. */
      let traceId: string | null = null;
      const fetchIssuer = createServiceFetch(input.client, {
        to: input.target,
        descriptor: CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
        baseUrl,
        onTrace: (trace) => {
          traceId = trace.traceId;
        },
      });
      const declared = CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR.operations.find(
        (entry) => entry.id === 'issue',
      );
      if (!declared) throw new Error('consumer-update-issue-operation-undeclared');
      const response = await fetchIssuer(
        new Request(new URL(declared.path, baseUrl).toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(ConsumerUpdateAdmissionRequestSchema.parse(request)),
          ...(signal ? { signal } : {}),
        }),
      );
      if (!response.ok) throw await admissionRefusal(response, traceId);
      return ConsumerUpdateAdmissionResponseSchema.parse(await response.json());
    },
  };
}

const ErrorEnvelopeSchema = z.looseObject({
  error: z.looseObject({
    code: z.string().min(1).max(200),
    /* Any length is read: a long cause keeps its code; the refusal prints a bounded part of it. */
    message: z.string().optional(),
    retryable: z.boolean().optional(),
  }),
});

/** How much of the issuer's cause a refusal prints. */
const REFUSAL_DETAIL_MAX = 4096;

/** A refusal of the issuer, with the cause its envelope carries; `retryable` says whether to ask again. */
export class ConsumerUpdateAdmissionRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly retryable: boolean,
    detail: string | null,
    readonly traceId: string | null,
  ) {
    const said =
      detail && detail.length > REFUSAL_DETAIL_MAX
        ? `${detail.slice(0, REFUSAL_DETAIL_MAX)}…`
        : detail;
    super(
      `consumer-update-admission-refused: ${status}${code ? ` ${code}` : ''}${said ? `: ${said}` : ' (the issuer named no cause; its own log has it)'}${traceId ? ` (trace ${traceId})` : ''}`,
    );
    this.name = 'ConsumerUpdateAdmissionRefusal';
  }
}

/** What stitchkit answers for a failure its handler did not type: a code that names no cause. */
const UNTYPED_FAILURE = 'INTERNAL_SERVER_ERROR';

/**
 * Read what the issuer said. An issuer of an earlier release types no refusal, and stitchkit answers
 * its failures with an envelope that names no cause: that is read as the bare status it is.
 */
export async function admissionRefusal(
  response: Response,
  traceId: string | null,
): Promise<ConsumerUpdateAdmissionRefusal> {
  // tolerates: a body that cannot be read; the refusal is then named by its status alone.
  const text = (await response.text().catch(() => '')).slice(0, 65_536);
  const parsed = ErrorEnvelopeSchema.safeParse(parseJsonOrNull(text));
  const envelope =
    parsed.success && parsed.data.error.code !== UNTYPED_FAILURE ? parsed.data : null;
  return new ConsumerUpdateAdmissionRefusal(
    response.status,
    envelope?.error.code ?? null,
    envelope?.error.retryable ?? false,
    envelope?.error.message ?? null,
    traceId,
  );
}
