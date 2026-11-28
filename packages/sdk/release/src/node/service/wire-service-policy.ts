import {
  SERVICE_MAX_INFLIGHT,
  SERVICE_MAX_REQUEST_BYTES,
  SERVICE_MAX_RESPONSE_BYTES,
  SERVICE_MAX_TIMEOUT_MS,
  type ServiceDeclaration,
  ServiceDescriptorSchema,
} from '@stitchwire/client/contracts';
import { z } from 'zod';
import { absolutePath } from '../../../../src/absolute-path.ts';
import {
  WireCallerSchema,
  type WireServiceCaller,
  wireDeclarationFile,
} from './wire-declaration.ts';

/**
 * Who this node lets call a service an application declares, and how much the node lets it ask for.
 *
 * Node policy on the border of the other node lists: the callers are names on somebody's fleet, so
 * neither the application nor this package knows them. An application declares the service and its
 * descriptor; the node says which callers may read it, which may call which `write` operation, and the
 * ceilings above which a descriptor is refused instead of clipped. A service no policy names is not
 * declared at all: a binding with nobody allowed to call it is not a service, and a binding open to
 * every caller is not a decision anybody took.
 */
const OperationIdSchema = ServiceDescriptorSchema.shape.operations.element.shape.id;
const LabelPattern = '[a-z0-9][a-z0-9-]*';

/** One label of a service name, or `*` for any single label in a policy pattern. */
const ServicePatternSchema = z
  .string()
  .max(128)
  .regex(new RegExp(`^(?:${LabelPattern}|\\*)(?:\\.(?:${LabelPattern}|\\*))+$`), {
    error:
      'wire service pattern is dot-separated lowercase labels, each a name or * for one label',
  });

const WriterSchema = z.strictObject({
  caller: WireCallerSchema,
  operations: z.array(OperationIdSchema).min(1).max(32),
});

export const WireServicePolicySchema = z
  .strictObject({
    service: ServicePatternSchema,
    /** Callers admitted to every `read` operation of the descriptor, without naming any of them. */
    readers: z.array(WireCallerSchema).max(32).default([]),
    /** Callers admitted to the `write` operations named, and to nothing else that writes. */
    writers: z.array(WriterSchema).max(32).default([]),
  })
  .superRefine((policy, context) => {
    if (policy.readers.length + policy.writers.length === 0)
      context.addIssue({
        code: 'custom',
        message: 'a wire service policy names at least one reader or writer',
      });
  });
export type WireServicePolicy = z.infer<typeof WireServicePolicySchema>;

const PositiveIntegerSchema = z.number().int().positive();

export const WireServicesProfileSchema = z.strictObject({
  /** The node's wire configuration whose `services.descriptors` list makes a declaration load. */
  nodeConfigFile: absolutePath('wire node configuration path must be absolute'),
  /** The name prefixes the fleet granted this node, each ending in a dot. */
  namespaces: z
    .array(
      z.string().regex(new RegExp(`^${LabelPattern}(?:\\.${LabelPattern})*\\.$`), {
        error: 'wire service namespace is dot-separated labels ending in a dot',
      }),
    )
    .min(1)
    .max(8),
  /**
   * The most a service may ask for; a descriptor above any of them is refused, never reduced. A node
   * cannot allow more than the Wire protocol does, so each figure is bounded by the client's own limit.
   */
  ceiling: z.strictObject({
    maxInflight: PositiveIntegerSchema.max(SERVICE_MAX_INFLIGHT),
    requestBytes: PositiveIntegerSchema.max(SERVICE_MAX_REQUEST_BYTES),
    responseBytes: PositiveIntegerSchema.max(SERVICE_MAX_RESPONSE_BYTES),
    timeoutMs: PositiveIntegerSchema.max(SERVICE_MAX_TIMEOUT_MS),
  }),
  policies: z.array(WireServicePolicySchema).min(1).max(32),
});
export type WireServicesProfile = z.infer<typeof WireServicesProfileSchema>;

/**
 * A service descriptor as the wire agent loads it: the agent parses the file with this schema, so a
 * route path, an operation or a limit it would refuse is refused here, before anything is written.
 */
export const WireServiceDescriptorSchema = ServiceDescriptorSchema;
export type WireServiceDescriptor = z.infer<typeof WireServiceDescriptorSchema>;

/** `owner.` admits `owner.delivery` and `owner.a.b`, never `owner` itself and never `ownerx.delivery`. */
export function serviceInWireNamespace(namespace: string, service: string): boolean {
  return service.length > namespace.length && service.startsWith(namespace);
}

function patternMatches(pattern: string, service: string): boolean {
  const wanted = pattern.split('.');
  const labels = service.split('.');
  return (
    wanted.length === labels.length &&
    wanted.every((label, index) => label === '*' || label === labels[index])
  );
}

const ServiceNameSchema = z
  .string()
  .max(128)
  .regex(new RegExp(`^${LabelPattern}(?:\\.${LabelPattern})+$`), {
    error: 'wire service name is dot-separated lowercase labels',
  });

/** The one policy that names a service; two that do, or none, refuse by name. */
export function wireServicePolicyFor(
  profile: WireServicesProfile,
  service: string,
): WireServicePolicy {
  const name = ServiceNameSchema.parse(service);
  if (!profile.namespaces.some((namespace) => serviceInWireNamespace(namespace, name)))
    throw new Error(
      `wire-service-outside-namespace: ${name} is not under ${profile.namespaces.join(', ')}`,
    );
  const matching = profile.policies.filter((policy) =>
    patternMatches(policy.service, name),
  );
  if (matching.length === 0)
    throw new Error(
      `wire-service-policy-absent: no policy of this node names ${name}, so no caller may be admitted to it`,
    );
  const [only] = matching;
  if (matching.length > 1 || !only)
    throw new Error(
      `wire-service-policy-ambiguous: ${matching.map((policy) => policy.service).join(', ')} all name ${name}`,
    );
  return only;
}

/**
 * The declaration a node's wire agent reads for an application's service.
 *
 * The limits are the largest the descriptor's operations ask for, so a service that exchanges
 * 350 KiB gets room for it and a small one does not inherit the room; every figure above the node's
 * ceiling is a refusal naming it. The callers come from the node's policy alone: a `write` operation
 * is allowed only to a writer that names it, and naming an operation the descriptor does not carry as
 * `write` is a refusal rather than a grant on nothing.
 */
export function wireServiceDeclaration(input: {
  profile: WireServicesProfile;
  descriptor: WireServiceDescriptor;
  service: string;
  descriptorPath: string;
  socketPath: string;
  endpointPath: string;
}): ServiceDeclaration {
  const policy = wireServicePolicyFor(input.profile, input.service);
  if (input.descriptor.service !== input.service)
    throw new Error(
      `wire-service-descriptor-service-mismatch: the descriptor names ${input.descriptor.service}, not ${input.service}`,
    );
  const writeOperations = new Set(
    input.descriptor.operations
      .filter((operation) => operation.effect === 'write')
      .map((operation) => operation.id),
  );
  const callers: WireServiceCaller[] = policy.readers.map((caller) => ({
    caller,
    scope: { kind: 'service-read' },
  }));
  for (const writer of policy.writers)
    for (const operation of writer.operations) {
      if (!writeOperations.has(operation))
        throw new Error(
          `wire-service-write-operation-unknown: ${writer.caller} is allowed ${operation}, which ${input.service} does not declare as a write operation`,
        );
      callers.push({ caller: writer.caller, scope: { kind: 'operation', operation } });
    }
  const operations = input.descriptor.operations;
  const limits = {
    requestBytes: Math.max(
      ...operations.map((operation) => operation.limits.requestBytes),
    ),
    responseBytes: Math.max(
      ...operations.map((operation) => operation.limits.responseBytes),
    ),
    timeoutMs: Math.max(...operations.map((operation) => operation.limits.timeoutMs)),
  };
  const ceiling = input.profile.ceiling;
  const figures: Array<[string, number, number]> = [
    ['maxInflight', input.descriptor.maxInflight, ceiling.maxInflight],
    ['requestBytes', limits.requestBytes, ceiling.requestBytes],
    ['responseBytes', limits.responseBytes, ceiling.responseBytes],
    ['timeoutMs', limits.timeoutMs, ceiling.timeoutMs],
  ];
  for (const [name, asked, allowed] of figures)
    if (asked > allowed)
      throw new Error(
        `wire-service-above-node-ceiling: ${input.service} asks for ${name} ${asked}, the node allows ${allowed}`,
      );
  return wireDeclarationFile({
    service: input.service,
    descriptorPath: input.descriptorPath,
    socketPath: input.socketPath,
    endpointPath: input.endpointPath,
    maxInflight: input.descriptor.maxInflight,
    limits,
    callers,
  });
}
