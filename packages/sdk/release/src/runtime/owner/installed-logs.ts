import type { RuntimeAction } from '../../contract/runtime-owner.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import type { createRuntimeEffectDriver } from '../driver/drivers.ts';
import { readRuntimeLog } from '../logs/logs.ts';
import { readTargetFileLog } from '../logs/target-logs.ts';
import type { RuntimeOperationOwner } from '../operation/operation.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { createObservedTargetRegistry } from '../target/observed-targets.ts';
import type { RuntimeOwnerInput } from './owner-input.ts';
import type { RuntimeTargetLogStream } from './owner-inputs.ts';
import { RuntimeTargetLogSliceSchema } from './owner-outcomes.ts';

/**
 * A target this node is about to read a log of, however it was addressed.
 *
 * Named rather than inferred, because the two ways in return the same three answers
 * and the shape is what keeps them answering the same three. `envAllowlist` is empty
 * for a sighting and that is the fact rather than a placeholder: nobody declared
 * anything about it, so there is nothing to redact and the page says so with a zero.
 */
type AddressedTarget =
  | {
      status: 'ok';
      target: RuntimeAction['target'];
      envAllowlist: readonly string[];
    }
  | { status: 'not-found' }
  | { status: 'expired' };

/** The two logs a node serves: the one of an operation, and the one a target writes whether or not anyone asked. */
export function createInstalledLogReaders(input: {
  profile: HostAppsProfile;
  catalog: RuntimeCatalogOwner;
  operations: RuntimeOperationOwner;
  observations: ReturnType<typeof createObservedTargetRegistry>;
  targetAdapters: Parameters<typeof createRuntimeEffectDriver>[0];
}): Required<Pick<RuntimeOwnerInput, 'logs' | 'targetLogs'>> {
  const { catalog, operations, observations, targetAdapters } = input;
  return {
    logs: async (request) => {
      const operation = await operations.lookup(request.operationId);
      const selected = operation
        ? (await catalog.describe(operation.definitionId)).definition
        : null;
      const action = selected?.actions.find((entry) => entry.id === request.actionId);
      const secrets =
        action?.envAllowlist.flatMap((name) => {
          const value = Bun.env[name];
          return value === undefined ? [] : [value];
        }) ?? [];
      return readRuntimeLog({ stateRoot: input.profile.stateRoot, secrets, ...request });
    },
    targetLogs: async (request, signal) => {
      signal.throwIfAborted();
      /*
       * Addressed by the target, because a service writes to its output whether
       * or not anybody pressed a button — and answered by the adapter that
       * already knows how to observe that kind, because that is where the
       * knowledge of where it writes already lives.
       */
      /*
       * Two ways in, and the second one is why this operation was half a mechanism
       * for a release. A declared action carries its own redaction allowlist; a
       * sighting carries none, because nobody declared anything about it — so the
       * page it produces says `declaredNames: 0` and means it. That number is
       * already the honest signal the slice was built to carry, which is what makes
       * reading an undeclared target's log safe to offer at all: the reader is told
       * exactly how much redaction there was, instead of inferring «redacted» from
       * the fact that redaction exists.
       */
      const declared = async (): Promise<AddressedTarget> => {
        // tolerates: a definition the catalog cannot describe; it addresses no target, so the answer is not-found, the same as for an unknown definition.
        const described = await catalog
          .describe(request.definitionId ?? '')
          .catch(() => null);
        const action = described?.definition?.actions.find(
          (entry) => entry.id === request.actionId,
        );
        return action === undefined
          ? { status: 'not-found' }
          : {
              status: 'ok',
              target: action.target,
              envAllowlist: action.envAllowlist,
            };
      };
      const sighted = (observationId: string): AddressedTarget => {
        const held = observations.resolve(observationId);
        return held === null
          ? { status: 'expired' }
          : { status: 'ok', target: held.action.target, envAllowlist: [] };
      };
      const addressed =
        request.observationId === undefined
          ? await declared()
          : sighted(request.observationId);
      if (addressed.status === 'expired') {
        /*
         * Its own word. An expired sighting is not a missing target: the target is
         * very likely still there, and the caller's correct move is to list again.
         * Answering `not-found` would say the service disappeared, which is the
         * alarming reading of a five-minute timer.
         */
        return RuntimeTargetLogSliceSchema.parse({
          schema: 'runtime-target-log-slice/v1',
          status: 'observation-expired',
          stream: request.stream,
          reason:
            'this observation has expired; ask observed-targets again and read on with the new id',
        });
      }
      if (addressed.status === 'not-found') {
        return RuntimeTargetLogSliceSchema.parse({
          schema: 'runtime-target-log-slice/v1',
          status: 'not-found',
          stream: request.stream,
          reason: 'this node holds no such action for that definition',
        });
      }
      const action = { target: addressed.target, envAllowlist: addressed.envAllowlist };
      const adapter = targetAdapters[action.target.kind];
      /* The same secrets the operation log redacts, from the same declaration. */
      const declaredSecrets = action.envAllowlist.flatMap((name) => {
        const value = Bun.env[name];
        return value === undefined ? [] : [value];
      });
      /*
       * A kind whose source is not a file answers the whole page itself, mapping its
       * native cursor into the same opaque token: systemd seeks by journal cursor,
       * and turning that into a byte offset would be inventing a position. Nothing
       * outside knows which of the two paths answered.
       */
      if (adapter?.readLog) {
        return adapter.readLog({
          target: action.target,
          stream: request.stream,
          ...(request.after === undefined ? {} : { after: request.after }),
          maxBytes: request.maxBytes,
          maxLines: request.maxLines,
          secrets: declaredSecrets,
          declaredSecretNames: action.envAllowlist.length,
          signal,
        });
      }
      const sources = await adapter?.logSources?.({
        target: action.target,
        signal,
      });
      const file = sources?.[request.stream];
      if (file === undefined) {
        const channels: RuntimeTargetLogStream[] = ['out', 'err', 'combined'];
        const available = channels.filter((channel) => sources?.[channel] !== undefined);
        return RuntimeTargetLogSliceSchema.parse({
          schema: 'runtime-target-log-slice/v1',
          status: 'unsupported',
          stream: request.stream,
          reason:
            available.length === 0
              ? `${action.target.kind} says nothing about where this target writes on this node`
              : `this target has no ${request.stream} channel; it writes ${available.join(' and ')}`,
          ...(available.length === 0 ? {} : { availableStreams: available }),
        });
      }
      return readTargetFileLog({
        file,
        stream: request.stream,
        ...(request.after === undefined ? {} : { after: request.after }),
        ...(request.from === undefined ? {} : { from: request.from }),
        maxBytes: request.maxBytes,
        maxLines: request.maxLines,
        secrets: declaredSecrets,
        /*
         * Both numbers, because they answer different questions: how much the
         * operator declared, and how much this node could actually apply. A
         * declared name whose value the node does not hold removes nothing.
         */
        declaredSecretNames: action.envAllowlist.length,
      });
    },
  };
}
