import { describe, expect, test } from 'bun:test';
import { LOCAL_API_VERSION } from '@stitchwire/client';
import { createServiceIngress } from '@stitchwire/client/server';
import { createHandler } from 'stitchkit/server';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import {
  RUNTIME_OWNER_INGRESS_PATH,
  RUNTIME_OWNER_SERVICE,
} from '../src/runtime/owner/owner-policy.ts';
import { RuntimeOwnerRefusalError } from '../src/runtime/owner/owner-refusal.ts';
import {
  type RuntimeOwnerAccess,
  runtimeOwnerService,
} from '../src/runtime/owner/owner-service.ts';
import { createRuntimeOwnerWireClient } from '../src/runtime/wire/owner-wire-client.ts';
import { consumerOwnerRuntimeFixture } from './consumer-owner-fixture.ts';

const access: RuntimeOwnerAccess = Object.assign(
  ({ caller, scope }: { caller: string; scope: string }) => {
    if (caller !== 'pinner' || scope !== 'dev-stand-pin') throw new Error('denied');
  },
  {
    grantedTargets: ({ caller, scope }: { caller: string; scope: string }) =>
      caller === 'pinner' && scope === 'dev-stand-pin' ? ['demo-stand'] : [],
  },
);

/**
 * The client of this release against a node door of the descriptor given, as the caller named.
 * The door and the owner service are the real ones; only the wire between them is a function.
 */
function ownerClientAgainst(descriptor: typeof RUNTIME_OWNER_DESCRIPTOR, caller: string) {
  const door = createServiceIngress({
    descriptor,
    handler: createHandler({
      services: [runtimeOwnerService(consumerOwnerRuntimeFixture(), access)],
    }),
  });
  return createRuntimeOwnerWireClient({
    target: 'runtime-node',
    client: {
      invokeService: async (call) => {
        const answered = await door(
          new Request(`http://ingress.invalid${RUNTIME_OWNER_INGRESS_PATH}`, {
            method: 'POST',
            body: JSON.stringify({
              v: 1,
              id: crypto.randomUUID(),
              caller,
              service: call.service,
              revision: call.revision,
              operation: call.operation,
              payload: call.payload,
            }),
          }),
        );
        return {
          v: LOCAL_API_VERSION,
          traceId: call.traceId ?? crypto.randomUUID(),
          outcome: {
            status: 'response',
            delivery: 'received',
            httpStatus: answered.status,
            payload: await answered.text(),
          },
        };
      },
      stream: () => {
        throw new Error('the pin-grants read answers one response');
      },
    },
  });
}

async function refusalOf(call: Promise<unknown>): Promise<RuntimeOwnerRefusalError> {
  const refused = await call.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(refused instanceof RuntimeOwnerRefusalError)) throw refused;
  return refused;
}

describe('an owner operation the node does not serve', () => {
  test('a node whose descriptor lacks dev-stand-pin-grants refuses it as undeclared, not as ungranted', async () => {
    expect(RUNTIME_OWNER_DESCRIPTOR.service).toBe(RUNTIME_OWNER_SERVICE);
    const current = ownerClientAgainst(RUNTIME_OWNER_DESCRIPTOR, 'pinner');
    expect(await current.devStandPinGrants()).toEqual({
      schema: 'dev-stand-pin-grants/v1',
      targets: ['demo-stand'],
    });

    const ungranted = await refusalOf(
      ownerClientAgainst(RUNTIME_OWNER_DESCRIPTOR, 'stranger').devStandPinGrants(),
    );
    expect(ungranted.status).toBe(403);

    const earlier = {
      ...RUNTIME_OWNER_DESCRIPTOR,
      operations: RUNTIME_OWNER_DESCRIPTOR.operations.filter(
        (operation) => operation.id !== 'dev-stand-pin-grants',
      ),
    };
    const undeclared = await refusalOf(
      ownerClientAgainst(earlier, 'pinner').devStandPinGrants(),
    );
    expect(undeclared.status).toBe(400);
    expect(undeclared.reason).toBe('operation is not declared');
  });

  test('a door of another revision refuses every operation, the served ones too', async () => {
    const other = { ...RUNTIME_OWNER_DESCRIPTOR, revision: '5' };
    for (const call of [
      ownerClientAgainst(other, 'pinner').devStandPinGrants(),
      ownerClientAgainst(other, 'pinner').capabilities(),
    ]) {
      const refused = await refusalOf(call);
      expect(refused.status).toBe(400);
      expect(refused.reason).toBe('service revision is not served here');
    }
  });
});
