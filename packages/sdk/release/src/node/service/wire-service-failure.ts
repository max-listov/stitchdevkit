import { z } from 'zod';

/**
 * Consumers can have their own version of `@stitchwire/client`. Validate the failure
 * outcome so the recorded refusal survives across package versions and JSON boundaries.
 */
const WireServiceFailureOutcomeSchema = z.looseObject({
  status: z.literal('failure'),
  code: z.enum([
    'cancelled',
    'capacity',
    'denied',
    'invalid-request',
    'invalid-response',
    'offline',
    'timeout',
    'unavailable',
    'unsupported',
  ]),
  delivery: z.enum(['not-dispatched', 'unknown']),
  refusal: z.enum(['capacity', 'none', 'policy', 'request']),
  retryAfterMs: z.number().nullable(),
  transportCause: z
    .enum([
      'acknowledgement-timeout',
      'lane-lost-after-dispatch',
      'no-connected-lane',
      'presence-pending-timeout',
      'target-offline',
    ])
    .nullable(),
  detail: z.string().optional(),
});

export type WireServiceFailureOutcome = z.infer<typeof WireServiceFailureOutcomeSchema>;

/**
 * What `code` and `refusal` DO and do not let a reader tell apart.
 *
 * Measured against a live broker, because the answer is not obvious from the
 * vocabulary and the first consumer to guess it will parse the message string —
 * and a string is not a contract.
 *
 * - `denied` with `refusal: 'policy'` means the caller may not make this call. It
 *   deliberately does NOT say whether the target exists: a node that does not
 *   exist and a node the caller has no grant for answer the same way, and that is
 *   the point rather than an omission — otherwise the refusal would be an existence
 *   oracle for a fleet the caller is not allowed to see.
 * - `denied` with `refusal: 'request'` means the call WAS allowed and the request
 *   itself is not acceptable — a timeout above the profile's maximum, for example.
 *   Same code, different party at fault, and only `refusal` says which.
 * - `unsupported` with `refusal: 'none'` means the call was allowed and the thing
 *   asked for is not offered — a service, revision or operation the target does not
 *   declare. `delivery` stays `not-dispatched`, so nothing reached the target.
 *
 * Two consequences, and the second is the one that bites. `code` alone is not enough:
 * `denied` covers both "you may not" and "your request is malformed", and the pair
 * with `refusal` is what separates them. And a policy refusal stops BEFORE every
 * other question, so a caller without a grant sees `denied/policy` for a target that
 * does not exist, a service that is not declared and a request that is invalid alike
 * — the wall stands in front of the distinctions rather than among them. A reader
 * measuring these codes from behind such a wall will conclude they are all the same,
 * and will be describing its own grants.
 *
 * So "no such node" and "no grant" are one answer on purpose. A consumer that wants
 * to tell a person «there is no such node» cannot learn it here, and should say what
 * it actually knows: that the call was refused by policy.
 */
/**
 * Whatever is carrying the outcome, asked about as a whole.
 *
 * The two functions below could have narrowed `unknown` by hand and then read the
 * property, but that needs a cast to say "this object has an `outcome`" — and a
 * cast is the assertion the schema is here to replace. An error object, a plain
 * JSON reply and a rejection value are all just "something with an outcome", which
 * is one shape and belongs in one schema. Loose, because the carrier is somebody
 * else's object and its other fields are none of this reader's business.
 */
const WireServiceFailureCarrierSchema = z.looseObject({
  outcome: WireServiceFailureOutcomeSchema,
});

/**
 * The failure itself, or `null` when this is not one.
 *
 * Returning the parsed value rather than the caller's object also
 * means the caller reads fields this package has validated instead of fields it
 * assumed — the difference shows up on the first outcome that lies about its shape.
 */
export function wireServiceFailureOf(value: unknown): WireServiceFailureOutcome | null {
  const parsed = WireServiceFailureCarrierSchema.safeParse(value);
  return parsed.success ? parsed.data.outcome : null;
}
