import { createServiceFetch, type WireClient } from '@stitchwire/client';
import { runtimeOwnerContract } from '../owner/owner-contract.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../owner/owner-descriptor.ts';
import {
  describeRefusal,
  requireRuntimeOwnerDescriptorOperation,
} from '../owner/owner-refusal.ts';

const BASE_URL = 'http://example.invalid';

export type Operation = keyof typeof runtimeOwnerContract.endpoints;

/** What the operation groups of the client share: one generated-descriptor fetch and its parsing. */
export function createOwnerTransport(input: {
  client: Pick<WireClient, 'invokeService' | 'stream'>;
  target: string;
}) {
  const fetchOwner = createServiceFetch(input.client, {
    to: input.target,
    descriptor: RUNTIME_OWNER_DESCRIPTOR,
    baseUrl: BASE_URL,
  });
  function post(declaredPath: string, body: unknown, signal?: AbortSignal) {
    return fetchOwner(
      new Request(new URL(declaredPath, BASE_URL).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      }),
    );
  }
  async function request(operation: Operation, payload: unknown) {
    const endpoint = runtimeOwnerContract.endpoints[operation];
    const declared = requireRuntimeOwnerDescriptorOperation(operation);
    const response = await post(declared.path, endpoint.input.parse(payload));
    if (!response.ok) throw await describeRefusal(operation, response);
    return response;
  }
  async function call<T extends Operation>(operation: T, payload: unknown) {
    const endpoint = runtimeOwnerContract.endpoints[operation];
    const response = await request(operation, payload);
    if ('output' in endpoint && endpoint.output)
      return endpoint.output.parse(await response.json());
    return response;
  }
  async function callWithOutput<Output>(
    operation: Operation,
    payload: unknown,
    output: { parse(value: unknown): Output },
  ): Promise<Output> {
    const response = await request(operation, payload);
    return output.parse(await response.json());
  }
  return { target: input.target, post, request, call, callWithOutput };
}

export type OwnerTransport = ReturnType<typeof createOwnerTransport>;
