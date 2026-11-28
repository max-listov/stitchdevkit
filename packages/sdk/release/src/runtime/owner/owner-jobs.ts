import type {
  NodeJob,
  NodeJobCatalog,
  NodeJobStartOutcome,
} from '../../node/job/node-job-contract.ts';
import {
  NodeJobCatalogSchema,
  NodeJobStartOutcomeSchema,
} from '../../node/job/node-job-contract.ts';
import type { RuntimeOwnerInput } from './owner-input.ts';

/** The jobs a node declares, forwarded rather than reimplemented. */
export function runtimeOwnerJobs(input: Pick<RuntimeOwnerInput, 'nodeId' | 'jobs'>) {
  return {
    /*
     * The jobs, forwarded rather than reimplemented. Nothing here consults the
     * catalog of definitions, and a job never appears in `list`: a job that showed
     * up among definitions would be a definition with no revision to fence, and the
     * first `expectedDefinitionRevision` against it would be a lie.
     */
    jobCatalog: async (): Promise<NodeJobCatalog> =>
      input.jobs?.owner.catalog() ??
      NodeJobCatalogSchema.parse({
        schema: 'node-job-catalog/v1',
        nodeId: input.nodeId,
        jobs: [],
      }),
    startJob: (request: {
      requestId: string;
      name: string;
      arguments: Record<string, string | number | boolean>;
    }): Promise<NodeJobStartOutcome> =>
      input.jobs?.owner.start(request) ??
      Promise.resolve(
        NodeJobStartOutcomeSchema.parse({
          status: 'unknown-job',
          reason: `this node declares no job named ${request.name}`,
        }),
      ),
    job: (jobId: string): Promise<NodeJob | null> =>
      input.jobs?.owner.lookup(jobId) ?? Promise.resolve(null),
    cancelJob: (jobId: string): Promise<NodeJob | null> =>
      input.jobs?.owner.cancel(jobId) ?? Promise.resolve(null),
    async observeJob(
      jobId: string,
      afterSequence: number | undefined,
      signal: AbortSignal,
    ) {
      const jobs = input.jobs;
      if (!jobs) throw new Error('node-job-not-found');
      const job = await jobs.owner.lookup(jobId);
      if (!job) throw new Error('node-job-not-found');
      return jobs.events.observe({
        job,
        ...(afterSequence === undefined ? {} : { afterSequence }),
        signal,
      });
    },
  };
}
