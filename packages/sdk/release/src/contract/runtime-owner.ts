import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { UtcInstantSchema } from '../../../src/index.ts';
import { RuntimeProjectSchema } from './runtime-attribution.ts';

export const RuntimeIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const RuntimeRevisionSchema = z.number().int().positive();

export const RuntimeObservedIdentitySchema = z.strictObject({
  nodeId: z.string().min(1),
  bootId: z.string().min(1),
  targetIdentity: z.string().min(1),
  startToken: z.string().min(1),
  processInstance: ProcessInstanceSchema.optional(),
  managerInvocation: z.string().min(1).nullable(),
  startedAt: UtcInstantSchema.nullable()
    .optional()
    .describe(
      'UTC ISO time when the target started, not its manager. Live observations always include it; null means unavailable. Historical observations may omit it. Not a fencing key.',
    ),
});
export type RuntimeObservedIdentity = z.infer<typeof RuntimeObservedIdentitySchema>;

const ManagerScopeSchema = z.string().min(1).max(256);

/**
 * The characters of a systemd unit name, one source for every schema that names a unit or a
 * prefix of one. The backslash is systemd's own escape, not a stray character: a unit
 * instantiated from a device path is named `systemd-fsck@dev-disk-by\x2duuid-4752\x2d1080.service`,
 * and a pattern without it cannot express a unit a node is running right now. Found by
 * enumerating a live node rather than by reading the grammar.
 */
export const SYSTEMD_UNIT_NAME = '[A-Za-z0-9@_.:\\\\-]+';

export const RuntimeTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('process'),
    checkoutRoot: AbsolutePathSchema,
    executable: z.string().min(1).max(4_096),
    args: z.array(z.string().max(4_096)).max(128).default([]),
  }),
  z.strictObject({
    kind: z.literal('shell'),
    checkoutRoot: AbsolutePathSchema,
    shell: z.enum(['/bin/sh', '/bin/bash', '/bin/zsh']),
    recipePath: AbsolutePathSchema,
    args: z.array(z.string().max(4_096)).max(128).default([]),
  }),
  z.strictObject({
    kind: z.literal('pm2'),
    managerScope: ManagerScopeSchema,
    osUid: z.number().int().nonnegative(),
    pmId: z.number().int().nonnegative(),
  }),
  z
    .strictObject({
      kind: z.literal('systemd'),
      domain: z.enum(['system', 'user']),
      osUid: z.number().int().nonnegative().nullable(),
      unit: z.string().regex(new RegExp(`^${SYSTEMD_UNIT_NAME}\\.(service|socket)$`)),
    })
    .superRefine((target, context) => {
      if (target.domain === 'user' && target.osUid === null)
        context.addIssue({
          code: 'custom',
          path: ['osUid'],
          message: 'a user systemd target requires an OS uid',
        });
    }),
  z.strictObject({
    kind: z.literal('container'),
    engine: z.enum(['docker', 'podman']),
    managerScope: ManagerScopeSchema,
    containerId: z.string().regex(/^[a-f0-9]{12,64}$/),
  }),
  z
    .strictObject({
      kind: z.literal('launchd'),
      domain: z.enum(['system', 'user', 'gui']),
      osUid: z.number().int().nonnegative().nullable(),
      label: z.string().min(1).max(256),
    })
    .superRefine((target, context) => {
      if (target.domain !== 'system' && target.osUid === null)
        context.addIssue({
          code: 'custom',
          path: ['osUid'],
          message: 'a user or GUI launchd target requires an OS uid',
        });
    }),
  z.strictObject({
    kind: z.literal('macos-app'),
    bundleId: z.string().min(1).max(256),
    applicationPath: AbsolutePathSchema,
    guiSessionUid: z.number().int().nonnegative(),
    supportsAdditionalInstances: z.boolean().default(false),
  }),
  z.strictObject({
    kind: z.literal('url-file'),
    value: z.union([z.url(), AbsolutePathSchema]),
    viewer: z.enum(['default', 'browser', 'editor']),
  }),
  z
    .strictObject({
      kind: z.literal('ios-expo'),
      projectRoot: AbsolutePathSchema,
      simulatorUdid: z.string().min(1).max(128),
      bundleId: z.string().min(1).max(256),
      expo: z.boolean(),
      applicationBundlePath: AbsolutePathSchema.optional(),
    })
    .superRefine((target, context) => {
      if (!target.expo && target.applicationBundlePath === undefined)
        context.addIssue({
          code: 'custom',
          path: ['applicationBundlePath'],
          message: 'a non-Expo iOS action requires an application bundle',
        });
    }),
]);
export type RuntimeTarget = z.infer<typeof RuntimeTargetSchema>;

const RuntimeReadinessSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({
    kind: z.literal('tcp'),
    host: z.enum(['127.0.0.1', '::1']),
    portFrom: z.enum(['fixed', 'binding']),
    timeoutMs: z.number().int().min(100).max(120_000),
  }),
  z.strictObject({
    kind: z.literal('http'),
    endpoint: z.string().startsWith('/').max(2_048),
    statuses: z.array(z.number().int().min(100).max(599)).min(1).max(32),
    bodyIncludes: z.string().max(1_024).optional(),
    timeoutMs: z.number().int().min(100).max(120_000),
  }),
  z.strictObject({
    kind: z.literal('adapter'),
    state: z.string().min(1).max(128),
    timeoutMs: z.number().int().min(100).max(120_000),
  }),
]);

const RuntimePortPolicySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('fixed'), port: z.number().int().min(1).max(65_535) }),
  z.strictObject({ kind: z.literal('automatic'), binding: RuntimeIdSchema }),
]);

export const RuntimeActionSchema = z
  .strictObject({
    id: RuntimeIdSchema,
    target: RuntimeTargetSchema,
    role: z.enum(['primary', 'additional']),
    ownership: z.enum(['owned', 'borrowed']),
    desired: z.enum(['running', 'stopped']),
    readiness: RuntimeReadinessSchema,
    port: RuntimePortPolicySchema.default({ kind: 'none' }),
    envAllowlist: z
      .array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/))
      .max(64)
      .default([]),
    secretRefs: z.array(RuntimeIdSchema).max(32).default([]),
    environmentBindings: z
      .array(
        z.strictObject({
          variable: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
          providerActionId: RuntimeIdSchema,
          providerEndpointId: RuntimeIdSchema,
          value: z.enum(['port', 'url']),
        }),
      )
      .max(32)
      .default([]),
    endpoints: z
      .array(
        z.strictObject({
          id: RuntimeIdSchema,
          binding: RuntimeIdSchema,
          path: z
            .string()
            .startsWith('/')
            .max(2_048)
            .refine(
              (value) =>
                !value.includes('..') && !value.includes('?') && !value.includes('#'),
              'endpoint path must not contain traversal, query or fragment',
            ),
          exposure: z.enum(['localhost', 'tailnet', 'public']),
        }),
      )
      .max(32)
      .default([]),
    project: RuntimeProjectSchema.optional(),
  })
  .superRefine((action, context) => {
    if (action.target.kind === 'url-file' && action.ownership !== 'borrowed')
      context.addIssue({
        code: 'custom',
        path: ['ownership'],
        message: 'URL/file actions are fire-and-forget and cannot own their viewer',
      });
    const bindingVariables = action.environmentBindings.map(
      (binding) => binding.variable,
    );
    if (new Set(bindingVariables).size !== bindingVariables.length)
      context.addIssue({
        code: 'custom',
        path: ['environmentBindings'],
        message: 'environment binding variables must be unique',
      });
    if (bindingVariables.some((variable) => action.envAllowlist.includes(variable)))
      context.addIssue({
        code: 'custom',
        path: ['environmentBindings'],
        message: 'a bound variable cannot also inherit a host environment value',
      });
    if (
      action.role === 'additional' &&
      action.target.kind === 'macos-app' &&
      !action.target.supportsAdditionalInstances
    )
      context.addIssue({
        code: 'custom',
        path: ['role'],
        message: 'this native application does not support additional instances',
      });
  });
export type RuntimeAction = z.infer<typeof RuntimeActionSchema>;

export const RuntimeEdgeSchema = z.strictObject({
  from: RuntimeIdSchema,
  to: RuntimeIdSchema,
  condition: z.enum(['ready', 'completed']),
  requirement: z.enum(['required', 'optional']),
  timeoutMs: z.number().int().min(100).max(300_000),
  endpointBinding: RuntimeIdSchema.optional(),
});

const RuntimeRemoteDependencySchema = z.strictObject({
  id: RuntimeIdSchema,
  nodeId: z.string().min(1).max(128),
  resourceId: RuntimeIdSchema,
  condition: z.enum(['ready', 'completed']),
  requirement: z.enum(['required', 'optional']),
  timeoutMs: z.number().int().min(100).max(300_000),
});

export const RuntimeDefinitionSchema = z
  .strictObject({
    schema: z.literal('runtime-definition/v1'),
    id: RuntimeIdSchema,
    revision: RuntimeRevisionSchema,
    label: z.string().min(1).max(256),
    actions: z.array(RuntimeActionSchema).min(1).max(128),
    edges: z.array(RuntimeEdgeSchema).max(512).default([]),
    remoteDependencies: z.array(RuntimeRemoteDependencySchema).max(128).default([]),
    maxParallel: z.number().int().min(1).max(32).default(4),
  })
  .superRefine((definition, context) => {
    const ids = definition.actions.map((action) => action.id);
    if (new Set(ids).size !== ids.length)
      context.addIssue({
        code: 'custom',
        path: ['actions'],
        message: 'action ids must be unique',
      });
    const known = new Set(ids);
    const remoteIds = definition.remoteDependencies.map((dependency) => dependency.id);
    if (new Set(remoteIds).size !== remoteIds.length)
      context.addIssue({
        code: 'custom',
        path: ['remoteDependencies'],
        message: 'remote dependency ids must be unique',
      });
    definition.actions.forEach((action, index) => {
      const endpointIds = action.endpoints.map((endpoint) => endpoint.id);
      if (new Set(endpointIds).size !== endpointIds.length)
        context.addIssue({
          code: 'custom',
          path: ['actions', index, 'endpoints'],
          message: 'endpoint ids must be unique within an action',
        });
      const automaticBinding =
        action.port.kind === 'automatic' ? action.port.binding : null;
      if (
        automaticBinding !== null &&
        !action.endpoints.some((endpoint) => endpoint.binding === automaticBinding)
      )
        context.addIssue({
          code: 'custom',
          path: ['actions', index, 'port', 'binding'],
          message: 'automatic port must name a declared endpoint binding',
        });
      for (const [bindingIndex, binding] of action.environmentBindings.entries()) {
        const provider = definition.actions.find(
          (candidate) => candidate.id === binding.providerActionId,
        );
        if (
          !provider?.endpoints.some(
            (endpoint) => endpoint.id === binding.providerEndpointId,
          )
        )
          context.addIssue({
            code: 'custom',
            path: ['actions', index, 'environmentBindings', bindingIndex],
            message: 'environment binding provider endpoint is missing',
          });
        if (
          !definition.edges.some(
            (edge) =>
              edge.from === binding.providerActionId &&
              edge.to === action.id &&
              edge.requirement === 'required',
          )
        )
          context.addIssue({
            code: 'custom',
            path: ['actions', index, 'environmentBindings', bindingIndex],
            message: 'environment binding requires a required provider edge',
          });
      }
    });
    definition.edges.forEach((edge, index) => {
      if (!known.has(edge.from))
        context.addIssue({
          code: 'custom',
          path: ['edges', index, 'from'],
          message: 'edge source is missing',
        });
      if (!known.has(edge.to))
        context.addIssue({
          code: 'custom',
          path: ['edges', index, 'to'],
          message: 'edge target is missing',
        });
      if (edge.from === edge.to)
        context.addIssue({
          code: 'custom',
          path: ['edges', index],
          message: 'self edges are not allowed',
        });
    });
  });
export type RuntimeDefinition = z.infer<typeof RuntimeDefinitionSchema>;

export const RuntimeResourceSchema = z.strictObject({
  schema: z.literal('runtime-resource/v1'),
  definitionId: RuntimeIdSchema,
  actionId: RuntimeIdSchema,
  definitionRevision: RuntimeRevisionSchema,
  target: RuntimeTargetSchema,
  desired: z.enum(['running', 'stopped']),
  port: RuntimePortPolicySchema,
  endpoints: RuntimeActionSchema.shape.endpoints,
  environmentBindings: RuntimeActionSchema.shape.environmentBindings,
  project: RuntimeProjectSchema.nullable(),
});
export type RuntimeResource = z.infer<typeof RuntimeResourceSchema>;

export function runtimeResourcesFromDefinition(
  definition: RuntimeDefinition,
): RuntimeResource[] {
  return RuntimeDefinitionSchema.parse(definition).actions.map((action) =>
    RuntimeResourceSchema.parse({
      schema: 'runtime-resource/v1',
      definitionId: definition.id,
      actionId: action.id,
      definitionRevision: definition.revision,
      target: action.target,
      desired: action.desired,
      port: action.port,
      endpoints: action.endpoints,
      environmentBindings: action.environmentBindings,
      project: action.project ?? null,
    }),
  );
}

export const RuntimeProposalSchema = z.strictObject({
  schema: z.literal('runtime-proposal/v1'),
  id: z.uuid(),
  provenance: z.enum(['package-script', 'listener', 'application', 'manual']),
  confidence: z.number().min(0).max(1),
  definition: RuntimeDefinitionSchema,
  status: z.literal('review-only'),
});
export type RuntimeProposal = z.infer<typeof RuntimeProposalSchema>;

export type RuntimeEdge = z.infer<typeof RuntimeEdgeSchema>;
