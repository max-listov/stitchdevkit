import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { LOG_FOLLOW_STREAM_LIMITS } from '../../log-follow/policy.ts';
import { DevStandIdSchema } from '../../node/dev-stands/contract.ts';
import {
  WireCallerSchema,
  type WireServiceCaller,
  wireDeclarationFile,
} from '../../node/service/wire-declaration.ts';
import { runtimeOwnerContract } from './owner-contract.ts';
import {
  RUNTIME_OWNER_INGRESS_PATH,
  RUNTIME_OWNER_MAX_INFLIGHT,
  RUNTIME_OWNER_MAX_REQUEST_BYTES,
  RUNTIME_OWNER_MAX_RESPONSE_BYTES,
  RUNTIME_OWNER_SERVICE,
  RUNTIME_OWNER_TIMEOUT_MS,
} from './owner-policy.ts';
import { type RuntimeOwnerScope, RuntimeOwnerScopeSchema } from './owner-scope.ts';

const RuntimeOwnerCallerSchema = z.strictObject({
  caller: WireCallerSchema,
  scopes: z.array(RuntimeOwnerScopeSchema).min(1),
  targets: z.array(DevStandIdSchema).min(1),
});
export const RuntimeOwnerServiceSchema = z.strictObject({
  nodeConfigFile: AbsolutePathSchema,
  callers: z.array(RuntimeOwnerCallerSchema).min(1),
});
export type RuntimeOwnerServiceDeclaration = z.infer<typeof RuntimeOwnerServiceSchema>;

const RUNTIME_OWNER_OPERATIONS_BY_SCOPE = Object.entries(
  runtimeOwnerContract.endpoints,
).reduce<Record<RuntimeOwnerScope, string[]>>(
  (operations, [operation, endpoint]) => {
    const scope = RuntimeOwnerScopeSchema.parse(
      'scope' in endpoint ? endpoint.scope : runtimeOwnerContract.meta.scope,
    );
    operations[scope].push(operation);
    return operations;
  },
  {
    'runtime-read': [],
    'runtime-open': [],
    'runtime-control': [],
    'runtime-force': [],
    'runtime-job': [],
    'dev-stand-pin': [],
    'app-control': [],
    'runtime-edit': [],
  },
);

export function runtimeOwnerDeclarationFileIn(serviceRoot: string): string {
  return path.join(path.resolve(serviceRoot), `${RUNTIME_OWNER_SERVICE}.json`);
}

export function runtimeOwnerDeclaration(input: {
  descriptorPath: string;
  /**
   * Where this node's socket is, asked of the platform and never defaulted.
   *
   * It was optional with a Linux literal behind it, and an optional platform path
   * is the mechanism of a whole family of defects rather than one of them: every
   * caller that forgets it publishes a door that exists on one platform, and the
   * file looks finished. A declaration written that way named
   * `/run/stitchdevkit/...` on a Mac that has no `/run/stitchdevkit` at all, beside
   * a sibling declaration in the same directory that resolved correctly. Required,
   * so forgetting it is a type error instead of a wrong path.
   */
  socketPath: string;
  callers: readonly z.infer<typeof RuntimeOwnerCallerSchema>[];
}) {
  const operationGrant = (caller: string, operation: string): WireServiceCaller => ({
    caller,
    scope: { kind: 'operation', operation },
  });
  return wireDeclarationFile({
    service: RUNTIME_OWNER_SERVICE,
    descriptorPath: input.descriptorPath,
    socketPath: input.socketPath,
    endpointPath: RUNTIME_OWNER_INGRESS_PATH,
    maxInflight: RUNTIME_OWNER_MAX_INFLIGHT,
    limits: {
      requestBytes: RUNTIME_OWNER_MAX_REQUEST_BYTES,
      responseBytes: RUNTIME_OWNER_MAX_RESPONSE_BYTES,
      timeoutMs: RUNTIME_OWNER_TIMEOUT_MS,
    },
    streamLimits: LOG_FOLLOW_STREAM_LIMITS,
    /*
     * StitchWire grants one declared operation at a time. The richer scope and
     * exact target set stay in the owner profile and are checked again after
     * routing; flattening them into invented wire vocabulary would make the
     * whole declaration fail closed before any handler can run.
     */
    /* A caller declared in several entries is granted each routed operation once. */
    callers: [
      ...new Map(
        input.callers.flatMap((entry) =>
          entry.scopes.flatMap((scope) =>
            RUNTIME_OWNER_OPERATIONS_BY_SCOPE[scope].map(
              (operation) =>
                [
                  JSON.stringify([entry.caller, operation]),
                  operationGrant(entry.caller, operation),
                ] satisfies [string, WireServiceCaller],
            ),
          ),
        ),
      ).values(),
    ],
  });
}
