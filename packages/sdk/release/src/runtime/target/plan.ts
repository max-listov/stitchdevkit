import { z } from 'zod';
import { canonicalDigest, Sha256HexSchema } from '../../../../src/index.ts';
import {
  type RuntimeDefinition,
  RuntimeDefinitionSchema,
  RuntimeIdSchema,
  type RuntimeObservedIdentity,
  RuntimeObservedIdentitySchema,
  type RuntimeTarget,
} from '../../contract/runtime-owner.ts';

export const RuntimeCapabilitySchema = z.strictObject({
  target: z.enum([
    'process',
    'shell',
    'pm2',
    'systemd',
    'container',
    'launchd',
    'macos-app',
    'url-file',
    'ios-expo',
  ]),
  operations: z.array(z.enum(['observe', 'start', 'stop', 'force', 'focus'])).min(1),
  readiness: z.array(z.enum(['none', 'tcp', 'http', 'adapter'])).min(1),
  variants: z.array(z.string().min(1)).optional(),
  /**
   * The output channels this kind can follow, declared rather than assumed.
   *
   * PM2 and launchd write two independent files with no shared clock, so they
   * offer `out` and `err` and no combined channel: merging them by time would
   * be an invention. A kind whose source is already one stream offers
   * `combined`. A consumer draws the buttons it is told about, the way it reads
   * `operations` instead of guessing from the platform.
   */
  streams: z.array(z.enum(['out', 'err', 'combined'])).optional(),
  /**
   * The only uid this kind acts as on this node, when it acts as exactly one.
   *
   * A target declares `osUid` and some kinds honour it: systemd reaches a user
   * manager with `--machine=<uid>@.host --user`, launchd puts the uid in the
   * domain it addresses. PM2 does not and cannot — there is one manager, reached
   * as one command, running as the node's own user — so the declared owner went
   * into the identity string and into nothing else. Measured on a live pm2 target
   * on 2026-09-22: `osUid: 0` was declared with an unchanged manager scope, the
   * plan passed it, and execution answered `succeeded`.
   *
   * The danger was never escalation; the driver runs as the node's user whatever
   * is written. The danger is that a declared value LOOKS like a check. Whoever
   * writes a definition reasonably believes `osUid` means something, and got a
   * silent yes for every value. So the kind states which uid it can honour, and
   * the plan refuses any other one before anything is touched — a refusal in the
   * preview is this node's established contract, and these values simply lived
   * outside it.
   *
   * Absent means the kind honours the uid it is given, which is the truth for
   * systemd and launchd and must not be confused with «no opinion».
   */
  actsAsOsUid: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).max(512).nullable(),
});
export type RuntimeCapability = z.infer<typeof RuntimeCapabilitySchema>;
export type RuntimePlanObservation =
  | { status: 'running'; identity: RuntimeObservedIdentity }
  | { status: 'stopped' }
  | { status: 'unknown'; reason: string };
export type RuntimeRemoteObservation =
  | { status: 'ready'; observedIdentity: string }
  | { status: 'not-ready' | 'unknown'; reason: string };

export const RuntimeRemotePlanDependencySchema = z.strictObject({
  id: RuntimeIdSchema,
  nodeId: z.string().min(1).max(128),
  resourceId: RuntimeIdSchema,
  requirement: z.enum(['required', 'optional']),
  status: z.enum(['ready', 'blocked']),
  observedIdentity: z.string().min(1).nullable(),
  reason: z.string().min(1).nullable(),
});

export const RuntimePlanStepSchema = z.strictObject({
  actionId: RuntimeIdSchema,
  effect: z.enum(['reuse', 'start', 'restart', 'stop', 'keep-stopped', 'blocked']),
  ownership: z.enum(['owned', 'borrowed']),
  targetDigest: Sha256HexSchema,
  blockedReason: z.string().min(1).max(512).nullable(),
  observedIdentity: RuntimeObservedIdentitySchema.nullable(),
  wave: z.number().int().nonnegative(),
});

export const RuntimePlanSchema = z.strictObject({
  schema: z.literal('runtime-plan/v1'),
  definitionId: RuntimeIdSchema,
  definitionRevision: z.number().int().positive(),
  digest: Sha256HexSchema,
  steps: z.array(RuntimePlanStepSchema).max(128),
  remoteDependencies: z.array(RuntimeRemotePlanDependencySchema).max(128),
  maxParallel: z.number().int().min(1).max(32),
});
export type RuntimePlan = z.infer<typeof RuntimePlanSchema>;

export class RuntimePlanError extends Error {
  constructor(
    readonly reason: 'cycle' | 'capability-missing' | 'invalid-definition',
    message: string,
  ) {
    super(message);
  }
}

export function runtimeTargetIdentity(target: RuntimeTarget): string {
  switch (target.kind) {
    case 'process':
      return `${target.kind}:${target.checkoutRoot}:${target.executable}`;
    case 'shell':
      return `${target.kind}:${target.checkoutRoot}:${target.shell}:${target.recipePath}`;
    case 'pm2':
      return `${target.kind}:${target.managerScope}:${target.osUid}:${target.pmId}`;
    case 'systemd':
      return `${target.kind}:${target.domain}:${target.osUid ?? '-'}:${target.unit}`;
    case 'container':
      return `${target.kind}:${target.engine}:${target.managerScope}:${target.containerId}`;
    case 'launchd':
      return `${target.kind}:${target.domain}:${target.osUid ?? '-'}:${target.label}`;
    case 'macos-app':
      return `${target.kind}:${target.guiSessionUid}:${target.bundleId}:${target.applicationPath}`;
    case 'url-file':
      return `${target.kind}:${target.viewer}:${target.value}`;
    case 'ios-expo':
      return `${target.kind}:${target.simulatorUdid}:${target.bundleId}:${target.projectRoot}`;
  }
}

function waves(definition: RuntimeDefinition): Map<string, number> {
  const incoming = new Map(definition.actions.map((action) => [action.id, 0]));
  const outgoing = new Map<string, string[]>(
    definition.actions.map((action): [string, string[]] => [action.id, []]),
  );
  for (const edge of definition.edges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)?.push(edge.to);
  }
  let ready = [...incoming.entries()]
    .filter(([, count]) => count === 0)
    .map(([id]) => id)
    .sort();
  const result = new Map<string, number>();
  let wave = 0;
  while (ready.length > 0) {
    const batch = ready;
    ready = [];
    for (const id of batch) {
      result.set(id, wave);
      for (const target of outgoing.get(id) ?? []) {
        const remaining = (incoming.get(target) ?? 0) - 1;
        incoming.set(target, remaining);
        if (remaining === 0) ready.push(target);
      }
    }
    ready.sort();
    wave += 1;
  }
  if (result.size !== definition.actions.length)
    throw new RuntimePlanError('cycle', 'runtime graph contains a dependency cycle');
  return result;
}

export function createRuntimePlan(input: {
  definition: RuntimeDefinition;
  capabilities: readonly RuntimeCapability[];
  observed?: ReadonlyMap<string, RuntimePlanObservation>;
  remoteObserved?: ReadonlyMap<string, RuntimeRemoteObservation>;
  /**
   * Who holds each fixed port this definition declares, read before the preview.
   *
   * A declared fixed port participated in exactly one condition — the one about
   * reusing an endpoint — and in nothing that asked whether the port is available.
   * Measured on a live pm2 target: `port: { kind: 'fixed', port: 45713 }` with that
   * port held by an unrelated process passed the plan, executed, answered
   * `succeeded`, and the conflict was named nowhere. The process then fails to bind
   * at a moment when nothing is watching, or worse, does not and serves nothing.
   *
   * Supplied rather than probed here, because this function touches no machine —
   * that is what lets a preview be computed for a node from somewhere else, and
   * what makes the digest a function of its inputs.
   */
  portHolders?: ReadonlyMap<number, 'free' | 'occupied'>;
  intent?: 'reconcile' | 'restart';
}): RuntimePlan {
  const parsed = RuntimeDefinitionSchema.safeParse(input.definition);
  if (!parsed.success)
    throw new RuntimePlanError(
      'invalid-definition',
      parsed.error.issues[0]?.message ?? 'invalid definition',
    );
  const definition = parsed.data;
  const actionWaves = waves(definition);
  const capabilities = new Map(
    input.capabilities.map((capability) => [capability.target, capability]),
  );
  const intent = input.intent ?? 'reconcile';
  const remoteDependencies = definition.remoteDependencies
    .map((dependency) => {
      const observation = input.remoteObserved?.get(dependency.id);
      return RuntimeRemotePlanDependencySchema.parse({
        id: dependency.id,
        nodeId: dependency.nodeId,
        resourceId: dependency.resourceId,
        requirement: dependency.requirement,
        status: observation?.status === 'ready' ? 'ready' : 'blocked',
        observedIdentity:
          observation?.status === 'ready' ? observation.observedIdentity : null,
        reason:
          observation?.status === 'ready'
            ? null
            : (observation?.reason ?? 'remote readiness is unavailable'),
      });
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  const requiredRemoteBlock = remoteDependencies.find(
    (dependency) =>
      dependency.requirement === 'required' && dependency.status === 'blocked',
  );
  const steps = definition.actions
    .map((action) => {
      const identity = runtimeTargetIdentity(action.target);
      const capability = capabilities.get(action.target.kind);
      const needs = action.desired === 'running' ? 'start' : 'stop';
      const observation = input.observed?.get(identity);
      const observedIdentity =
        observation?.status === 'running' ? observation.identity : null;
      const observed = observedIdentity !== null;
      const variant = action.target.kind === 'container' ? action.target.engine : null;
      const restart =
        intent === 'restart' &&
        action.desired === 'running' &&
        action.ownership === 'owned';
      const borrowedRestartDependency =
        intent === 'restart' &&
        action.desired === 'running' &&
        action.ownership === 'borrowed';
      /*
       * A declared owner this kind cannot become. Checked before anything about
       * readiness or ports, because it is a statement about the target's identity:
       * a plan that proceeds has already agreed to act as somebody, and acting as
       * the wrong somebody is not a detail to be discovered by its effects.
       */
      const declaredOsUid =
        'osUid' in action.target && typeof action.target.osUid === 'number'
          ? action.target.osUid
          : null;
      const wrongOwner =
        capability?.actsAsOsUid !== undefined &&
        declaredOsUid !== null &&
        declaredOsUid !== capability.actsAsOsUid;
      /*
       * A fixed port somebody else is holding, refused before the start rather
       * than after it. Only when the target itself is known to be stopped: a
       * running target holding its own port is the ordinary case, and an
       * unreadable observation is not evidence of a conflict.
       */
      const fixedPort = action.port.kind === 'fixed' ? action.port.port : null;
      const portTaken =
        fixedPort !== null &&
        action.desired === 'running' &&
        observation?.status === 'stopped' &&
        input.portHolders?.get(fixedPort) === 'occupied';
      const blockedReason = requiredRemoteBlock
        ? `remote ${requiredRemoteBlock.nodeId}/${requiredRemoteBlock.resourceId}: ${requiredRemoteBlock.reason}`
        : wrongOwner
          ? `${action.target.kind} on this node acts as uid ${capability?.actsAsOsUid} and cannot become uid ${declaredOsUid}; the declared owner is read here rather than carried into the identity string unchecked`
          : portTaken
            ? `port ${fixedPort} is held by another process and this target is not running; a fixed port is refused before the start, not discovered by it`
            : observation?.status === 'unknown'
              ? observation.reason
              : variant !== null &&
                  capability?.variants &&
                  !capability.variants.includes(variant)
                ? `${variant} is not installed on this node`
                : !capability?.operations.includes(needs)
                  ? (capability?.reason ??
                    `${action.target.kind} does not support ${needs} on this node`)
                  : restart && !capability.operations.includes('stop')
                    ? `${action.target.kind} does not support restart on this node`
                    : borrowedRestartDependency && !observed
                      ? 'borrowed restart dependency is not running and will not be mutated'
                      : observed &&
                          action.endpoints.length > 0 &&
                          action.port.kind !== 'fixed'
                        ? 'reused endpoint requires a fixed port or a transferable live lease'
                        : !capability.readiness.includes(action.readiness.kind)
                          ? `${action.target.kind} does not support ${action.readiness.kind} readiness on this node`
                          : null;
      return RuntimePlanStepSchema.parse({
        actionId: action.id,
        effect: blockedReason
          ? 'blocked'
          : action.desired === 'stopped'
            ? observed
              ? 'stop'
              : 'keep-stopped'
            : restart && observed
              ? 'restart'
              : observed
                ? 'reuse'
                : 'start',
        ownership:
          intent === 'restart'
            ? action.ownership
            : observed
              ? 'borrowed'
              : action.ownership,
        targetDigest: canonicalDigest({ identity }),
        blockedReason,
        observedIdentity,
        wave: actionWaves.get(action.id),
      });
    })
    .sort(
      (left, right) =>
        left.wave - right.wave || left.actionId.localeCompare(right.actionId),
    );
  const semantic = {
    definitionId: definition.id,
    definitionRevision: definition.revision,
    steps,
    remoteDependencies,
    maxParallel: definition.maxParallel,
  };
  return RuntimePlanSchema.parse({
    schema: 'runtime-plan/v1',
    ...semantic,
    digest: canonicalDigest(semantic),
  });
}
