import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  type DeclaredNodeJob,
  type NodeJob,
  type NodeJobCatalog,
  NodeJobCatalogSchema,
  NodeJobSchema,
  type NodeJobStartOutcome,
  NodeJobStartOutcomeSchema,
  resolveNodeJobArgv,
} from './node-job-contract.ts';
import {
  executeNodeJob,
  interruptNodeJob,
  type NodeJobExecutionServices,
} from './node-job-execution.ts';
import type { NodeJobStore } from './node-job-store.ts';

/** What actually runs a job, so nothing here has to know about processes. */
export interface NodeJobRunner {
  run(input: {
    jobId: string;
    command: string;
    argv: readonly string[];
    limits: DeclaredNodeJob['limits'];
    signal: AbortSignal;
  }): Promise<{ exitCode: number | null; signal: string | null; reason: string | null }>;
  /**
   * Whether the machine can spare what this job reserves.
   *
   * Asked before the accept and not after it, because the whole point of the
   * reservation is a refusal the caller sees. A node that cannot measure answers
   * with its reason, and the job is refused rather than started unmeasured: that is
   * the same fail-closed choice the build admission made after a release was
   * refused for memory nobody was going to spend.
   */
  admit?(input: {
    limits: DeclaredNodeJob['limits'];
  }): Promise<{ status: 'admitted' } | { status: 'refused'; reason: string }>;
}

export function createNodeJobOwner(input: {
  store: NodeJobStore;
  nodeId: string;
  bootId: () => Promise<string>;
  declarations: readonly DeclaredNodeJob[];
  loadDeclarations?: () => Promise<readonly DeclaredNodeJob[]>;
  runner: NodeJobRunner;
  now?: () => Date;
  onChange?: (job: NodeJob) => void | Promise<void>;
}) {
  const now = () => (input.now?.() ?? new Date()).toISOString();
  const declarations = async () => {
    const jobs = input.loadDeclarations
      ? await input.loadDeclarations()
      : input.declarations;
    if (new Set(jobs.map((job) => job.name)).size !== jobs.length)
      throw new Error('duplicate-node-job-name');
    return new Map(jobs.map((job) => [job.name, job]));
  };
  const controllers = new Map<string, AbortController>();

  async function save(job: NodeJob): Promise<NodeJob> {
    const next = NodeJobSchema.parse({
      ...job,
      sequence: job.sequence + 1,
      updatedAt: now(),
    });
    await input.store.put(next);
    await input.onChange?.(next);
    return next;
  }

  const services: NodeJobExecutionServices = {
    store: input.store,
    runner: input.runner,
    save,
    now,
    declarations,
    controllers,
  };
  const execute = (jobId: string) => executeNodeJob(services, jobId);

  return {
    async catalog(): Promise<NodeJobCatalog> {
      const declared = await declarations();
      return NodeJobCatalogSchema.parse({
        schema: 'node-job-catalog/v1',
        nodeId: input.nodeId,
        jobs: [...declared.values()]
          .map((job) => ({
            name: job.name,
            label: job.label,
            parameters: job.parameters,
            limits: job.limits,
            resumable: job.resumable,
          }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      });
    },
    async start(request: {
      requestId: string;
      name: string;
      arguments: Record<string, string | number | boolean>;
    }): Promise<NodeJobStartOutcome> {
      return input.store.withAdmission(async () => {
        const existing = await input.store.findRequest(request.requestId);
        if (existing) {
          if (
            existing.name !== request.name ||
            canonicalDigest(existing.arguments) !== canonicalDigest(request.arguments)
          ) {
            return NodeJobStartOutcomeSchema.parse({
              status: 'idempotency-conflict',
              reason: 'this requestId already names a different job or arguments',
            });
          }
          return NodeJobStartOutcomeSchema.parse({
            status: 'already-accepted',
            job: existing,
          });
        }
        const job = (await declarations()).get(request.name);
        /*
         * By name, and the refusal says so. A node that fell back to running what it
         * was given would be the thing this whole design refuses: an arbitrary command
         * string from the caller. There is no field for one, and this is the branch
         * that would have been it.
         */
        if (job === undefined)
          return NodeJobStartOutcomeSchema.parse({
            status: 'unknown-job',
            reason: `this node declares no job named ${request.name}`,
          });
        const resolved = resolveNodeJobArgv({ job, arguments: request.arguments });
        if (resolved.status !== 'ok')
          return NodeJobStartOutcomeSchema.parse({
            status: 'invalid-arguments',
            reason: resolved.reason,
          });
        const admission = await input.runner.admit?.({ limits: job.limits });
        if (admission?.status === 'refused')
          return NodeJobStartOutcomeSchema.parse({
            status: 'refused',
            reason: admission.reason,
          });
        const at = now();
        const accepted = NodeJobSchema.parse({
          schema: 'node-job/v1',
          jobId: randomUUID(),
          requestId: request.requestId,
          name: job.name,
          arguments: request.arguments,
          argvDigest: canonicalDigest({ command: job.command, argv: resolved.argv }),
          nodeId: input.nodeId,
          bootId: await input.bootId(),
          status: 'accepted',
          sequence: 0,
          phases: [{ phase: 'accepted', reason: null, at }],
          cancelRequested: false,
          outcome: null,
          createdAt: at,
          updatedAt: at,
        });
        await input.store.put(accepted);
        await input.onChange?.(accepted);
        /* Not awaited: the accept is durable, and the work is the node's from here. */
        void execute(accepted.jobId);
        return NodeJobStartOutcomeSchema.parse({ status: 'accepted', job: accepted });
      });
    },
    lookup: (jobId: string) => input.store.get(jobId),
    listUnsettled: () => input.store.listUnsettled(),
    async cancel(jobId: string): Promise<NodeJob | null> {
      const job = await input.store.get(jobId);
      if (!job) return null;
      if (!['accepted', 'running'].includes(job.status)) return job;
      const saved = await save({ ...job, cancelRequested: true });
      controllers.get(jobId)?.abort();
      return saved;
    },
    /**
     * What the node says about work that was in flight when it went away.
     *
     * Two facts, kept apart because they are different and both are true sometimes:
     * a record from ANOTHER boot means the machine restarted, and a record from THIS
     * boot means the owner process restarted while the machine kept running. A
     * resumable job runs again from the start; anything else is `interrupted` with
     * which of the two happened. What never happens is the record disappearing —
     * the thing a detached process does, and the reason the node is asked at all.
     */
    async recoverAll(): Promise<NodeJob[]> {
      const boot = await input.bootId();
      const recovered: NodeJob[] = [];
      for (const job of await input.store.listUnsettled()) {
        const rebooted = job.bootId !== boot;
        const reason = rebooted
          ? 'the machine rebooted while this job was in flight'
          : 'the node owner restarted while this job was in flight';
        const declaration = (await declarations()).get(job.name);
        if (declaration?.resumable === true) {
          /*
           * Returned to `accepted` before it is run again, and the record says why.
           *
           * A job found `running` is the ordinary case rather than the exception: the
           * store is written before the work begins and again the moment it does, so
           * anything interrupted mid-flight is `running` on disk. Resuming only from
           * `accepted` would therefore have resumed almost nothing — and the state it
           * skipped is precisely the state the declaration promised was safe to
           * repeat. `resumable` is that promise; the node cannot discover it, which is
           * why it is declared rather than inferred.
           */
          recovered.push(
            await save({
              ...job,
              status: 'accepted',
              phases: [
                ...job.phases,
                {
                  phase: 'accepted',
                  reason: `${reason}; this job declares itself repeatable and is run again from the start`,
                  at: now(),
                },
              ],
            }),
          );
          void execute(job.jobId);
          continue;
        }
        recovered.push(
          await interruptNodeJob(
            services,
            job,
            `${reason}; it is declared interrupted rather than assumed complete`,
          ),
        );
      }
      return recovered;
    },
  };
}
export type NodeJobOwner = ReturnType<typeof createNodeJobOwner>;
