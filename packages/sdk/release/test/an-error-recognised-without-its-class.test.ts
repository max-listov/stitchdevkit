import { describe, expect, test } from 'bun:test';
import { LOCAL_API_VERSION } from '@stitchwire/client/contracts';
import {
  type WireServiceFailureOutcome,
  wireServiceFailureOf,
} from '../src/node/service/wire-service-failure.ts';

/** Whether the wire refused: the parsed failure is there. */
const isFailure = (value: unknown) => wireServiceFailureOf(value) !== null;

const outcome: WireServiceFailureOutcome = {
  status: 'failure',
  code: 'unavailable',
  delivery: 'not-dispatched',
  refusal: 'none',
  retryAfterMs: null,
  transportCause: 'no-connected-lane',
  detail: 'the node declares no service for this read',
};

/**
 * Two copies of one class, which is the whole subject.
 *
 * A vendored package and a consumer's own copy produce classes that are identical
 * in every way a reader cares about and different in the one way `instanceof`
 * asks about. Declaring the second class here reproduces that exactly: same name,
 * same fields, same behaviour, unrelated prototype.
 */
class VendoredWireServiceError extends Error {
  constructor(readonly outcome: WireServiceFailureOutcome) {
    super(outcome.code);
  }
}
class ConsumersOwnWireServiceError extends Error {
  constructor(readonly outcome: WireServiceFailureOutcome) {
    super(outcome.code);
  }
}

describe('a wire failure recognised without its class', () => {
  /*
   * The control the predicate exists for. This assertion is what the consumer's
   * own code did, and it is false — not flaky, false — so a refusal with a named
   * reason took the branch meant for an unexpected crash and reached a person as
   * "internal error".
   */
  test('instanceof across two copies of the class is false, which is why shape is read', () => {
    const fromVendor = new VendoredWireServiceError(outcome);
    expect(fromVendor instanceof ConsumersOwnWireServiceError).toBe(false);
    expect(isFailure(fromVendor)).toBe(true);
  });

  test('a failure from either copy is recognised, and the outcome comes back parsed', () => {
    for (const error of [
      new VendoredWireServiceError(outcome),
      new ConsumersOwnWireServiceError(outcome),
    ]) {
      expect(isFailure(error)).toBe(true);
      expect(wireServiceFailureOf(error)).toMatchObject({
        code: 'unavailable',
        delivery: 'not-dispatched',
        transportCause: 'no-connected-lane',
      });
    }
  });

  /*
   * A plain object carrying the same contract is recognised too, and deliberately:
   * an outcome that arrived as JSON never had a class in the first place, and a
   * reader that demanded one would refuse the very shape the contract guarantees.
   */
  test('an outcome that arrived as JSON is recognised without any class at all', () => {
    expect(isFailure({ outcome: JSON.parse(JSON.stringify(outcome)) })).toBe(true);
  });

  test('a successful outcome is not a failure', () => {
    expect(
      isFailure({
        outcome: {
          status: 'response',
          delivery: 'received',
          httpStatus: 200,
          payload: '{}',
        },
      }),
    ).toBe(false);
  });

  /*
   * The negative controls that keep the predicate from being a synonym for "has a
   * field called outcome". Each one is a real shape a caller could hand it.
   */
  test('a foreign object with a similar field is not a failure', () => {
    expect(isFailure({ outcome: 'failure' })).toBe(false);
    expect(isFailure({ outcome: { status: 'failure' } })).toBe(false);
    expect(isFailure(new Error('plain'))).toBe(false);
    expect(isFailure(null)).toBe(false);
    expect(isFailure('failure')).toBe(false);
    expect(wireServiceFailureOf({ outcome: { status: 'failure' } })).toBeNull();
  });

  /*
   * Loose about keys, strict about values, and the asymmetry is the lesson a whole
   * wave paid for: a node added one capability field and a strict consumer refused
   * the entire answer, so two live nodes read as unreachable. An unknown key is the
   * contract growing; an unknown VALUE of a known key is a failure this reader
   * cannot claim to understand.
   */
  test('an unknown key passes and an unknown value of a known key does not', () => {
    expect(isFailure({ outcome: { ...outcome, addedLater: 'whatever' } })).toBe(true);
    expect(isFailure({ outcome: { ...outcome, delivery: 'teleported' } })).toBe(false);
  });
});

/*
 * The two refusals a live broker actually produces, kept beside the predicate so the
 * comment above them cannot drift away from what the wire does. Measured, not assumed:
 * a call to a node that does not exist answered `denied`/`policy`, and a call to a
 * reachable node for a service it does not declare answered `unsupported`/`none`.
 * Both are failures this reader recognises, and only the second one says anything
 * about existence.
 */
describe('the two refusals a live wire produces', () => {
  const policyRefusal = {
    status: 'failure',
    code: 'denied',
    delivery: 'not-dispatched',
    retryAfterMs: null,
    refusal: 'policy',
    transportCause: null,
  };
  const notOffered = {
    status: 'failure',
    code: 'unsupported',
    delivery: 'not-dispatched',
    retryAfterMs: null,
    refusal: 'none',
    transportCause: null,
  };

  /* Allowed, and the request itself refused: same code as policy, different party. */
  const badRequest = {
    status: 'failure',
    code: 'denied',
    delivery: 'not-dispatched',
    retryAfterMs: null,
    refusal: 'request',
    transportCause: null,
  };

  test('code alone does not separate «you may not» from «your request is malformed»', () => {
    const policy = wireServiceFailureOf({ v: LOCAL_API_VERSION, outcome: policyRefusal });
    const request = wireServiceFailureOf({ v: LOCAL_API_VERSION, outcome: badRequest });
    expect(policy?.code).toBe(request?.code);
    expect([policy?.refusal, request?.refusal]).toEqual(['policy', 'request']);
  });

  test('both are recognised, and they differ in the pair a consumer should read', () => {
    for (const outcome of [policyRefusal, notOffered, badRequest]) {
      expect(isFailure({ v: LOCAL_API_VERSION, outcome })).toBe(true);
    }
    const policy = wireServiceFailureOf({ v: LOCAL_API_VERSION, outcome: policyRefusal });
    const absent = wireServiceFailureOf({ v: LOCAL_API_VERSION, outcome: notOffered });
    /*
     * The pair, not the code alone: a consumer telling a person why the call failed
     * reads both, because `refusal` is what separates "you may not" from "it is not
     * offered" and the code alone has carried either meaning in other transports.
     */
    expect([policy?.code, policy?.refusal]).toEqual(['denied', 'policy']);
    expect([absent?.code, absent?.refusal]).toEqual(['unsupported', 'none']);
  });

  /*
   * And the envelope shape the client really returns, because the first reader of
   * this file will hold that and not a bare outcome — a mistake already made once,
   * where the envelope was passed in wrapped a second time and the predicate's
   * truthful `false` looked like a defect in the predicate.
   */
  test('the client envelope is what the predicate is given', () => {
    expect(isFailure({ v: LOCAL_API_VERSION, outcome: policyRefusal })).toBe(true);
    expect(isFailure({ outcome: { v: LOCAL_API_VERSION, outcome: policyRefusal } })).toBe(
      false,
    );
  });
});
