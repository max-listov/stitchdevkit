import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import type {
  RuntimeAction,
  RuntimeObservedIdentity,
} from '../../contract/runtime-owner.ts';
import type { RuntimeEffectDriver } from '../operation/operation-driver.ts';
import { runtimeObservedIdentityDigest } from './identity-fence.ts';

export const RuntimeExternalCloseIntentSchema = z.strictObject({
  schema: z.literal('runtime-external-close-intent/v1'),
  intentId: z.uuid(),
  targetId: z.string().min(1).max(128),
  observationId: z.string().min(1).max(256),
  identityDigest: Sha256HexSchema,
  expiresAt: UtcInstantSchema,
});

type Observation = {
  targetId: string;
  action: RuntimeAction;
  identity: RuntimeObservedIdentity;
};

type ExternalReviewOutcome =
  | {
      status: 'reviewed';
      intent: z.infer<typeof RuntimeExternalCloseIntentSchema>;
    }
  | { status: 'not-found'; reason: string };
type ExternalCloseOutcome =
  | { status: 'closed' }
  | {
      status: 'not-found' | 'stale-intent' | 'identity-changed' | 'unknown' | 'refused';
      reason: string;
    };

/** A one-shot close grant; success never admits the target into the editable catalog. */
export function createRuntimeExternalCloseOwner(input: {
  observe: (observationId: string) => Promise<Observation | null>;
  driver: RuntimeEffectDriver;
  ttlMs?: number;
  now?: () => Date;
}) {
  const intents = new Map<
    string,
    {
      public: z.infer<typeof RuntimeExternalCloseIntentSchema>;
      used: boolean;
    }
  >();
  const now = input.now ?? (() => new Date());
  const sweep = () => {
    const at = now().getTime();
    for (const [id, held] of intents)
      if (Date.parse(held.public.expiresAt) <= at) intents.delete(id);
  };
  return {
    target: (intentId: string) => {
      sweep();
      return intents.get(intentId)?.public.targetId ?? null;
    },
    async review(
      targetId: string,
      observationId: string,
    ): Promise<ExternalReviewOutcome> {
      const observation = await input.observe(observationId);
      if (!observation || observation.targetId !== targetId)
        return {
          status: 'not-found',
          reason: 'the exact observed target is unavailable',
        };
      const intent = RuntimeExternalCloseIntentSchema.parse({
        schema: 'runtime-external-close-intent/v1',
        intentId: randomUUID(),
        targetId,
        observationId,
        identityDigest: runtimeObservedIdentityDigest(observation.identity),
        expiresAt: new Date(now().getTime() + (input.ttlMs ?? 30_000)).toISOString(),
      });
      sweep();
      // Bounded FIFO includes consumed tombstones; eviction only revokes authority.
      if (intents.size >= 1_024) {
        const oldest = intents.keys().next().value;
        if (oldest !== undefined) intents.delete(oldest);
      }
      intents.set(intent.intentId, { public: intent, used: false });
      return { status: 'reviewed', intent };
    },
    async close(intentId: string, force: boolean): Promise<ExternalCloseOutcome> {
      const held = intents.get(intentId);
      sweep();
      if (!held) return { status: 'not-found', reason: 'close intent does not exist' };
      if (held.used)
        return {
          status: 'stale-intent',
          reason: 'close intent was already consumed',
        };
      held.used = true;
      if (new Date(held.public.expiresAt).getTime() <= now().getTime())
        return { status: 'stale-intent', reason: 'close intent expired' };
      const current = await input.observe(held.public.observationId);
      if (Date.parse(held.public.expiresAt) <= now().getTime())
        return {
          status: 'stale-intent',
          reason: 'close intent expired during observation',
        };
      if (
        !current ||
        current.targetId !== held.public.targetId ||
        runtimeObservedIdentityDigest(current.identity) !== held.public.identityDigest
      )
        return {
          status: 'identity-changed',
          reason: 'observed manager scope or birth identity changed',
        };
      const result = await input.driver.stop({
        action: current.action,
        identity: current.identity,
        force,
        signal: new AbortController().signal,
      });
      return result.status === 'stopped'
        ? { status: 'closed' }
        : {
            status: result.status === 'unknown' ? 'unknown' : 'refused',
            reason: result.reason ?? 'target owner refused close',
          };
    },
  };
}
export type RuntimeExternalCloseOwner = ReturnType<
  typeof createRuntimeExternalCloseOwner
>;
