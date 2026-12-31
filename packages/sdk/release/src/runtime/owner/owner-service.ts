import { serviceCaller } from '@stitchwire/client/server';
import { AppError, forbidden, implement, unauthorized } from 'stitchkit/server';
import { DevStandPinGrantsSchema } from '../../node/dev-stands/contract.ts';
import type { RuntimeOwner } from './owner.ts';
import { runtimeOwnerContract } from './owner-contract.ts';
import type { RuntimeOwnerScope } from './owner-scope.ts';

type RuntimeOwnerAuthorize = (input: {
  caller: string;
  scope: RuntimeOwnerScope;
  target: string | null;
}) => void | Promise<void>;

/**
 * Who may ask the owner what, and which targets a caller holds under a scope.
 *
 * The two halves are one declaration, so both are required: an access that answers the first
 * and not the second would let `dev-stand-pin` through while `dev-stand-pin-grants` said the
 * caller holds nothing.
 */
export type RuntimeOwnerAccess = RuntimeOwnerAuthorize & {
  grantedTargets: (input: {
    caller: string;
    scope: RuntimeOwnerScope;
  }) => readonly string[] | Promise<readonly string[]>;
};

function devStandOwnerHandlers(
  owner: RuntimeOwner,
  access: RuntimeOwnerAccess,
  caller: (request: Request | undefined) => string,
  authorize: RuntimeOwnerAuthorize,
) {
  return {
    'dev-stand-pin-grants': async ({ req }: { req?: Request }) => {
      const verifiedCaller = caller(req);
      await authorize({
        caller: verifiedCaller,
        scope: 'dev-stand-pin',
        target: null,
      });
      const granted = await access.grantedTargets({
        caller: verifiedCaller,
        scope: 'dev-stand-pin',
      });
      return DevStandPinGrantsSchema.parse({
        schema: 'dev-stand-pin-grants/v1',
        targets: [...new Set(granted)].sort(),
      });
    },
    'dev-stand-pin': async ({
      input,
      req,
    }: {
      input: { standId: string; until: string; reason: string };
      req?: Request;
    }) => {
      const verifiedCaller = caller(req);
      await authorize({
        caller: verifiedCaller,
        scope: 'dev-stand-pin',
        target: input.standId,
      });
      return owner.pinDevStand({
        standId: input.standId,
        until: input.until,
        reason: input.reason,
        setBy: verifiedCaller,
      });
    },
    'dev-stand-unpin': async ({
      input,
      req,
    }: {
      input: { standId: string };
      req?: Request;
    }) => {
      await authorize({
        caller: caller(req),
        scope: 'dev-stand-pin',
        target: input.standId,
      });
      return owner.unpinDevStand({ standId: input.standId });
    },
  };
}

export function runtimeOwnerService(owner: RuntimeOwner, access: RuntimeOwnerAccess) {
  const caller = (request: Request | undefined) => {
    if (!request) unauthorized('runtime owner request context is unavailable');
    const value = serviceCaller({ req: request })?.caller;
    if (!value) unauthorized('runtime owner caller is unnamed');
    return value;
  };
  const authorize: RuntimeOwnerAuthorize = async (request) => {
    try {
      await access(request);
    } catch (error) {
      if (AppError.is(error)) throw error;
      forbidden('runtime owner caller is not granted this scope and target');
    }
  };
  return implement(runtimeOwnerContract, {
    capabilities: async ({ req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.capabilities();
    },
    list: async ({ req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.list();
    },
    /*
     * The only listing here that does not go through something declared first.
     * The grant is the node-wide read one, and deliberately so: a per-target
     * grant cannot be checked against targets the caller is asking us to name.
     */
    'observed-targets': async ({ req, signal }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.observedTargets(signal);
    },
    /*
     * Every unit is a target of its own: a caller granted one stand's units cannot reach another
     * stand by naming its units beside them. The verified caller travels to the journal.
     */
    'app-control': async ({ input, req }) => {
      const verifiedCaller = caller(req);
      for (const unit of input.units)
        await authorize({ caller: verifiedCaller, scope: 'app-control', target: unit });
      return owner.controlApps({ ...input, caller: verifiedCaller });
    },
    describe: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: input.definitionId,
      });
      return owner.describe(input.definitionId);
    },
    search: async ({ input, req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.search(input.query);
    },
    register: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-edit',
        target: input.definition.id,
      });
      return owner.register(input.expectedCatalogRevision, input.definition);
    },
    update: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-edit',
        target: input.definition.id,
      });
      return owner.update(input.expectedCatalogRevision, input.definition);
    },
    remove: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-edit',
        target: input.definitionId,
      });
      return owner.remove(
        input.expectedCatalogRevision,
        input.definitionId,
        input.expectedDefinitionRevision,
      );
    },
    propose: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-edit',
        target: input.proposal.definition.id,
      });
      return owner.propose(input.proposal);
    },
    'external-close-review': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-open',
        target: input.targetId,
      });
      return owner.externalCloseReview(input.targetId, input.observationId);
    },
    'external-close': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-control',
        target: owner.externalCloseTarget(input.intentId),
      });
      return owner.externalClose(input.intentId, false);
    },
    'external-force-close': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-force',
        target: owner.externalCloseTarget(input.intentId),
      });
      return owner.externalClose(input.intentId, true);
    },
    plan: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: input.definitionId,
      });
      return owner.plan(input.definitionId, input.expectedDefinitionRevision);
    },
    'transition-preview': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: input.definitionId,
      });
      return owner.previewTransition(input);
    },
    'transition-execute': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-control',
        target: input.definitionId,
      });
      return owner.executeTransition(input);
    },
    'restart-preview': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: input.definitionId,
      });
      return owner.previewRestart(input);
    },
    'restart-execute': async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-control',
        target: input.definitionId,
      });
      return owner.executeRestart(input);
    },
    start: async ({ input, req }) => {
      await authorize({
        caller: caller(req),
        scope: 'runtime-control',
        target: input.definitionId,
      });
      return owner.start(input);
    },
    operation: async ({ input, req }) => {
      const operation = await owner.operation(input.operationId);
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: operation?.definitionId ?? null,
      });
      return operation;
    },
    open: async ({ input, req }) => {
      const operation = await owner.operation(input.operationId);
      await authorize({
        caller: caller(req),
        scope: 'runtime-open',
        target: operation?.definitionId ?? null,
      });
      return owner.open(input);
    },
    logs: async ({ input, req }) => {
      const operation = await owner.operation(input.operationId);
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: operation?.definitionId ?? null,
      });
      return owner.logs(input);
    },
    'target-logs': async ({ input, req, signal }) => {
      /*
       * The same scope and the same target as any other operation on this
       * target. A log often carries more than a button does, so reading one must
       * not be an easier door into a service somebody is not allowed to control.
       *
       * Addressed by a sighting, the target grant is `null` for the reason the
       * listing above gives: a per-target grant cannot be checked against a target
       * nobody declared, so what is required is the node-wide read grant that
       * produced the sighting in the first place. Nothing is widened by this — a
       * caller who may not list cannot obtain an `observationId` at all — but the
       * boundary is worth stating, because the alternative reading is that an
       * undeclared target is an easier door than a declared one.
       */
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: input.definitionId ?? null,
      });
      return owner.targetLogs(input, signal);
    },
    /* The same grant as one page: a subscription is the same reading, told instead of asked. */
    'target-logs-follow': async ({ input, req, signal }) => {
      const verifiedCaller = caller(req);
      await authorize({
        caller: verifiedCaller,
        scope: 'runtime-read',
        target: input.definitionId ?? null,
      });
      return owner.followTargetLogs({ ...input, caller: verifiedCaller }, signal);
    },
    /*
     * The job surface, and the grants it asks for.
     *
     * The catalog and a status read take the node-wide read grant: neither names a
     * definition, so a per-target grant has nothing to check against — the same
     * reason `observed-targets` reads node-wide. Starting and cancelling take
     * `runtime-job`, which is not `runtime-control`: a caller allowed to restart a
     * service has not thereby been allowed to make the machine spend four hours on
     * something, and the reverse holds too.
     */
    jobs: async ({ req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.jobCatalog();
    },
    'job-start': async ({ input, req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-job', target: input.name });
      return owner.startJob({
        requestId: input.requestId,
        name: input.name,
        arguments: input.arguments,
      });
    },
    'job-status': async ({ input, req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.job(input.jobId);
    },
    'job-cancel': async ({ input, req }) => {
      const job = await owner.job(input.jobId);
      await authorize({
        caller: caller(req),
        scope: 'runtime-job',
        target: job?.name ?? null,
      });
      return owner.cancelJob(input.jobId);
    },
    'job-observe': async ({ input, signal, req }) => {
      await authorize({ caller: caller(req), scope: 'runtime-read', target: null });
      return owner.observeJob(input.jobId, input.afterSequence, signal);
    },
    ...devStandOwnerHandlers(owner, access, caller, authorize),
    cancel: async ({ input, req }) => {
      const operation = await owner.operation(input.operationId);
      await authorize({
        caller: caller(req),
        scope: 'runtime-control',
        target: operation?.definitionId ?? null,
      });
      return owner.cancel(input.operationId);
    },
    observe: async ({ input, signal, req }) => {
      const operation = await owner.operation(input.operationId);
      await authorize({
        caller: caller(req),
        scope: 'runtime-read',
        target: operation?.definitionId ?? null,
      });
      return owner.observe(input.operationId, input.afterSequence, signal);
    },
  });
}
