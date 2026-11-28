import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/index.ts';
import {
  type RuntimeAttribution,
  RuntimeAttributionSchema,
  type RuntimePlatformOwner,
  type RuntimeThirdParty,
} from '../../contract/runtime-attribution.ts';
import {
  type RuntimeAction,
  RuntimeActionSchema,
  type RuntimeObservedIdentity,
  RuntimeTargetSchema,
} from '../../contract/runtime-owner.ts';
import { RuntimeInstallationInventorySchema } from '../owner/installation-contract.ts';
import type { ObservedTransientUnit } from './unit-declarations.ts';

/*
 * The half of the mechanism that was missing.
 *
 * Every listing this owner published went through something declared first:
 * definitions, deployments, the apps profile. Nothing answered «what is running
 * on this node right now», so a target without a registry entry had no address —
 * while the same node declared it could read that target's logs and restart it.
 * `external-close-review` made the gap exact rather than merely inconvenient: it
 * ACCEPTS an `observationId` and no published operation ever produced one.
 *
 * What an adapter can do and what it was asked are two different things, and the
 * difference is why this is not a projection of something internal. Every adapter
 * answers about a target it is GIVEN — `observe(target, signal)` — and the name
 * came from a declaration. None of them enumerated anything, so enumeration is
 * new work per driver and a driver that has not learnt it says so by name.
 */

/**
 * The part of a target adapter this listing uses, and nothing more.
 *
 * Written with method syntax rather than function-typed properties, deliberately and
 * for the same reason `RuntimeTargetAdapter` is: a driver is written against ONE kind
 * of target while this map holds the union, and only method syntax is bivariant
 * enough to accept it. Function-typed properties are strictly contravariant under
 * `strictFunctionTypes`, so they refused every real driver and the only way past was
 * an assertion at each call site — which is a fixture deciding something about the
 * production types. Sound at runtime because a sighting is only ever handed back to
 * the driver that produced it.
 */
export type RuntimeObservingAdapter = {
  listObserved?(input: { signal: AbortSignal }): Promise<ObservedTargetListing>;
  observe?(input: {
    action: RuntimeAction;
    target: z.infer<typeof RuntimeTargetSchema>;
    signal: AbortSignal;
  }): Promise<
    | { status: 'running'; identity: RuntimeObservedIdentity }
    | { status: 'stopped'; identity: null }
    | { status: 'unknown'; identity: null; reason: string }
  >;
};

const ObservedTargetStatusSchema = z.enum(['running', 'stopped', 'unknown']);

/** The bound the detail is written against, named once and read where it is applied. */
export const OBSERVED_DETAIL_MAX = 512;
/** How many targets one driver publishes on one page, named for the same reason. */
export const OBSERVED_TARGET_PAGE_MAX = 512;

/**
 * The detail collapsed to what the schema accepts, at the point the answer is built.
 *
 * Reported from a production node and reproduced in the mechanism, not in the field: about one
 * round in three refused `observed-targets` ENTIRELY with `detail: Too big`. The schema
 * below is the node's own, so the `.parse` further down threw, and a thrown ZodError
 * leaves the handler as one 400 for the whole node — two hundred and thirteen live
 * targets gone because one of them had a long description, which a consumer reads as a
 * broken link. Which target it was is not known: sampled from outside, nothing on that
 * node produced a detail over 300 characters in sixty consecutive rounds, so the
 * overflowing sighting was transient. That is also why the refusal below is named
 * per target — so the next one identifies itself instead of being hunted.
 *
 * Applied here rather than in each of the four drivers, and that is the source in the
 * sense that matters: the drivers produce text, this function produces the ANSWER, and
 * every sighting from every driver — including one written later — passes through it.
 * Four call sites would be four chances to forget the bound, which is exactly the fault
 * being fixed.
 */
export function observedTargetDetail(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const collapsed = raw.replaceAll(/\s+/gu, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length <= OBSERVED_DETAIL_MAX
    ? collapsed
    : `${collapsed.slice(0, OBSERVED_DETAIL_MAX - 1)}…`;
}

const ObservedRuntimeTargetSchema = z.strictObject({
  /** The driver's own name for it: a PM2 name, a unit, a container, a label. */
  identity: z.string().min(1).max(256),
  status: ObservedTargetStatusSchema,
  /** Whatever the driver can add that a person reads: an image, a description. */
  detail: z.string().max(OBSERVED_DETAIL_MAX).nullable(),
  /**
   * The address `external-close-review` already accepts, and the one this
   * operation exists to hand out. Opaque and short-lived: it names an
   * observation, not a target, and an observation goes stale.
   */
  observationId: z.string().min(1).max(256),
  /** Addressable coordinates, which is what makes the listing usable at all. */
  target: RuntimeTargetSchema,
  attribution: RuntimeAttributionSchema.optional(),
});
type ObservedRuntimeTarget = z.infer<typeof ObservedRuntimeTargetSchema>;

/**
 * A target the driver saw and this owner could not publish, named.
 *
 * The second half of the same fault. Before this, one sighting that failed to describe
 * itself — a detail over the bound, an identity the schema refuses, a `docker inspect`
 * that threw while the listing was being assembled — took the whole node with it. A
 * driver already knows how to be `unavailable` by name; a single target had no such
 * word, so it borrowed the node's. Now it has one: the listing stays, and what fell out
 * of it is stated with the reason it fell.
 */
const RefusedObservedTargetSchema = z.strictObject({
  identity: z.string().min(1).max(256),
  reason: z.string().min(1).max(256),
});
type RefusedObservedTarget = z.infer<typeof RefusedObservedTargetSchema>;

const ObservedDriverPageSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('listed'),
    kind: z.string().min(1).max(32),
    targets: z.array(ObservedRuntimeTargetSchema).max(OBSERVED_TARGET_PAGE_MAX),
    /*
     * Absent when nothing fell out, rather than an empty array: a reader that has
     * to distinguish «nothing was refused» from «refusals are not reported by this
     * version» can do it, and one that does not care sees no new field at all.
     */
    refused: z
      .array(RefusedObservedTargetSchema)
      .min(1)
      .max(OBSERVED_TARGET_PAGE_MAX)
      .optional(),
  }),
  /*
   * A driver that cannot enumerate says so by name and never answers with an
   * empty list: an empty list is the statement «nothing is running here», and on
   * a node with a dozen containers that statement is a lie a panel would draw.
   */
  z.strictObject({
    status: z.literal('unsupported'),
    kind: z.string().min(1).max(32),
    reason: z.string().min(1).max(256),
  }),
  /** The driver can enumerate and this attempt did not: the manager answered badly. */
  z.strictObject({
    status: z.literal('unavailable'),
    kind: z.string().min(1).max(32),
    reason: z.string().min(1).max(256),
  }),
]);
type ObservedDriverPage = z.infer<typeof ObservedDriverPageSchema>;

export const ObservedTargetsPageSchema = z.strictObject({
  schema: z.literal('runtime-observed-targets/v1'),
  nodeId: z.string().min(1).max(128),
  bootId: z.string().min(1).max(128),
  observedAt: UtcInstantSchema,
  drivers: z.array(ObservedDriverPageSchema).max(16),
  installation: RuntimeInstallationInventorySchema.optional(),
});
export type ObservedTargetsPage = z.infer<typeof ObservedTargetsPageSchema>;

/** What a driver answers when it is asked what it sees, before an id is issued. */
export type ObservedTargetSighting = {
  identity: string;
  status: z.infer<typeof ObservedTargetStatusSchema>;
  detail?: string | undefined;
  target: z.infer<typeof RuntimeTargetSchema>;
  /** Present only while it runs; `external-close-review` fences on it. */
  observed?: RuntimeObservedIdentity | undefined;
  /**
   * The directory the manager says the process runs in. Evidence for attribution
   * only; the page does not publish it.
   */
  workingDirectory?: string | undefined;
  /** Manager-reported executable or script, when no working directory is available. */
  program?: string | undefined;
  /**
   * The compose project a container was created from, as its labels say.
   * Evidence for attribution only; the page does not publish it.
   */
  compose?: { workingDirectory: string; service?: string | undefined } | undefined;
  /**
   * Transient systemd unit metadata (`Transient=yes`), as `systemctl show` reported it.
   * Evidence for attribution only; the page does not publish it.
   */
  transient?: ObservedTransientUnit | undefined;
  /**
   * The operating system's own claim on the unit's definition, when it has one.
   * Evidence for attribution; published only inside the attribution it decides.
   */
  platform?: RuntimePlatformOwner | undefined;
  /**
   * Evidence that somebody else wrote it — a signed application bundle, a
   * Homebrew keg. Published only inside the attribution it decides.
   */
  thirdParty?: RuntimeThirdParty | undefined;
};

/**
 * Three answers, because a driver has three genuinely different things to say.
 *
 * `listed` is what it holds. `unavailable` is «I can enumerate and this attempt
 * did not» — the manager answered badly. `unsupported` is the one added last and
 * the one this file's whole argument is about: «I could enumerate, and nobody has
 * told me where to look». pm2 cannot be asked without a `PM2_HOME`, and launchd
 * cannot be asked without a domain; both of those come from a declaration, and
 * guessing either is the platform literal this project removes on sight. Before
 * this, a driver in that state fell into the same `unsupported` as one that never
 * learnt to enumerate, so «the node was not configured» and «the driver has no
 * such code» read identically — and only one of them is something an operator can
 * fix.
 */
export type ObservedTargetListing =
  | { status: 'listed'; targets: readonly ObservedTargetSighting[] }
  | { status: 'unavailable'; reason: string }
  | { status: 'unsupported'; reason: string };

type StoredObservation = {
  targetId: string;
  action: RuntimeAction;
  /**
   * Null when the target was seen not running.
   *
   * An observed identity is evidence of one particular run; a target that is not
   * running has none, and inventing one would turn «this exact process» into «the
   * name it used to hold». The address still exists — a stopped container's log
   * is a thing a person reads — so the id is issued either way, and the close
   * path is what refuses.
   */
  identity: RuntimeObservedIdentity | null;
  recordedAt: number;
};

const DEFAULT_OBSERVATION_TTL_MS = 5 * 60 * 1_000;

/**
 * Where an `observationId` comes from and what it still means when it is used.
 *
 * Short-lived on purpose. The close path fences on the identity again, so this
 * expiry is the second guard rather than the only one — but an id that outlives
 * what it describes turns «this exact process» into «whatever holds that name
 * now», and that is the whole distinction the close path is built to keep.
 */
export function createObservedTargetRegistry(input?: {
  ttlMs?: number;
  now?: () => Date;
}) {
  const ttlMs = input?.ttlMs ?? DEFAULT_OBSERVATION_TTL_MS;
  const now = input?.now ?? (() => new Date());
  const observations = new Map<string, StoredObservation>();
  const sweep = (at: number): void => {
    for (const [id, stored] of observations) {
      if (at - stored.recordedAt >= ttlMs) observations.delete(id);
    }
  };
  return {
    record(entry: {
      targetId: string;
      action: RuntimeAction;
      identity: RuntimeObservedIdentity | null;
    }): string {
      const at = now().getTime();
      sweep(at);
      const observationId = `obs1_${randomUUID()}`;
      observations.set(observationId, { ...entry, recordedAt: at });
      return observationId;
    },
    /** What `external-close-review` takes: a run, or nothing to close. */
    async read(observationId: string) {
      const at = now().getTime();
      sweep(at);
      const stored = observations.get(observationId);
      if (!stored?.identity) return null;
      return {
        targetId: stored.targetId,
        action: stored.action,
        identity: stored.identity,
      };
    },
    /** What a log read takes: an address, which a stopped target still has. */
    resolve(observationId: string) {
      const at = now().getTime();
      sweep(at);
      const stored = observations.get(observationId);
      return stored ? { targetId: stored.targetId, action: stored.action } : null;
    },
    size: () => observations.size,
  };
}
type ObservedTargetRegistry = ReturnType<typeof createObservedTargetRegistry>;

/**
 * The action an observed target is addressed through.
 *
 * `borrowed`, always: this node did not start it and admitting otherwise would
 * let a close read as ownership. `desired: 'stopped'` states what the only
 * effect reachable from here would do, and nothing here executes it.
 */
function observedTargetAction(sighting: ObservedTargetSighting): RuntimeAction {
  return RuntimeActionSchema.parse({
    id: 'observed',
    target: sighting.target,
    role: 'additional',
    ownership: 'borrowed',
    desired: 'stopped',
    readiness: { kind: 'none' },
  });
}

/**
 * The name a refusal carries, which must itself never be the thing that refuses.
 *
 * A sighting whose identity is empty or oversized is one of the reasons a target gets
 * refused, so the refusal cannot simply quote it: that would throw inside the handler
 * for the refusal and take the node again. An unnamed sighting is stated as unnamed.
 */
function refusedIdentity(raw: string): string {
  const collapsed = raw.replaceAll(/\s+/gu, ' ').trim();
  if (collapsed.length === 0) return 'a sighting the driver did not name';
  return collapsed.length <= 256 ? collapsed : `${collapsed.slice(0, 255)}…`;
}

/** The first line of what went wrong, bounded — the reason, not a stack. */
function refusalReason(error: unknown): string {
  const message =
    error instanceof Error
      ? (error.message
          .split('\n')
          .find((line) => line.trim().length > 0)
          ?.trim() ?? '')
      : '';
  if (message.length === 0) return 'this target could not be described';
  return message.length <= 256 ? message : `${message.slice(0, 255)}…`;
}

/**
 * Every driver asked what it sees, and every sighting given an address.
 *
 * The identity is filled by the adapter's own `observe` rather than by the
 * listing: the two would otherwise be two implementations of «is it running and
 * which run is it», and the second one would be the untested one. What the
 * listing adds is the half that did not exist — a name nobody declared, and an
 * `observationId` the close path already knows how to take.
 */
export async function listObservedTargets(input: {
  adapters: Readonly<Record<string, RuntimeObservingAdapter>>;
  registry: ObservedTargetRegistry;
  nodeId: string;
  bootId: () => Promise<string>;
  signal: AbortSignal;
  now?: () => Date;
  /** Product attribution of one sighting, computed while the manager's own evidence is at hand. */
  attribute?: (
    sighting: ObservedTargetSighting,
  ) => RuntimeAttribution | Promise<RuntimeAttribution>;
}): Promise<ObservedTargetsPage> {
  const now = input.now ?? (() => new Date());
  const drivers: ObservedDriverPage[] = [];
  for (const [kind, adapter] of Object.entries(input.adapters).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    input.signal.throwIfAborted();
    if (!adapter.listObserved) {
      drivers.push({
        status: 'unsupported',
        kind,
        /* Named, because «this driver has not learnt to enumerate» and «nothing
         * is running here» are different facts and an empty list says the second. */
        reason: `the ${kind} driver does not enumerate what it sees`,
      });
      continue;
    }
    const listing = await adapter.listObserved({ signal: input.signal });
    if (listing.status !== 'listed') {
      /*
       * The driver's own word is carried through rather than flattened. «Nobody
       * declared where to look» and «the manager answered badly» are one retry and
       * one configuration change apart, and a single status sends the reader down
       * the wrong one of the two.
       */
      drivers.push({ status: listing.status, kind, reason: listing.reason });
      continue;
    }
    const targets: ObservedRuntimeTarget[] = [];
    const refused: RefusedObservedTarget[] = [];
    for (const sighting of listing.targets) {
      input.signal.throwIfAborted();
      /*
       * The page bound reached is a refusal too, and by name. A node with more
       * services than fit was the same node-wide 400 as a long detail — the array
       * bound is on the page schema, so the parse at the end threw for everyone.
       * Cutting the list silently would be the empty-list lie in miniature.
       */
      if (targets.length >= OBSERVED_TARGET_PAGE_MAX) {
        refused.push({
          identity: refusedIdentity(sighting.identity),
          reason: `the ${kind} driver sees more than ${OBSERVED_TARGET_PAGE_MAX} targets and this one is past the page`,
        });
        continue;
      }
      try {
        const action = observedTargetAction(sighting);
        const observed =
          sighting.status === 'running' && adapter.observe
            ? await adapter.observe({
                action,
                target: sighting.target,
                signal: input.signal,
              })
            : null;
        const identity = observed?.status === 'running' ? observed.identity : null;
        const attribution = input.attribute ? await input.attribute(sighting) : undefined;
        input.signal.throwIfAborted();
        targets.push(
          ObservedRuntimeTargetSchema.parse({
            identity: sighting.identity,
            /* What the adapter answered wins over what the listing guessed: the
             * listing read a table, the adapter asked the manager about this one. */
            status: observed ? observed.status : sighting.status,
            detail: observedTargetDetail(sighting.detail) ?? null,
            observationId: input.registry.record({
              targetId: sighting.identity,
              action,
              identity,
            }),
            target: sighting.target,
            ...(attribution ? { attribution } : {}),
          }),
        );
      } catch (error) {
        input.signal.throwIfAborted();
        /*
         * The whole build of one sighting is inside this, not only the parse: the
         * adapter's own `observe` runs here, and a manager that threw about one
         * container had the same node-wide effect. An `observationId` may already
         * have been issued for a target that ends up refused; it names nothing
         * anybody holds and expires on the registry's own TTL.
         */
        refused.push({
          identity: refusedIdentity(sighting.identity),
          reason: refusalReason(error),
        });
      }
    }
    drivers.push({
      status: 'listed',
      kind,
      targets,
      ...(refused.length === 0 ? {} : { refused }),
    });
  }
  const bootId = await input.bootId();
  input.signal.throwIfAborted();
  return ObservedTargetsPageSchema.parse({
    schema: 'runtime-observed-targets/v1',
    nodeId: input.nodeId,
    bootId,
    observedAt: now().toISOString(),
    drivers,
  });
}
