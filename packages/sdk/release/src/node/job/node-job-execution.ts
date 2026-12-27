import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { NodeJobRunner } from './node-job.ts';
import {
  type DeclaredNodeJob,
  type NodeJob,
  resolveNodeJobArgv,
} from './node-job-contract.ts';
import type { NodeJobStore } from './node-job-store.ts';

/** What the owner lends one execution of a job. */
export interface NodeJobExecutionServices {
  store: NodeJobStore;
  runner: NodeJobRunner;
  save(job: NodeJob): Promise<NodeJob>;
  now(): string;
  declarations(): Promise<Map<string, DeclaredNodeJob>>;
  controllers: Map<string, AbortController>;
}

/** A job that cannot go on is settled as interrupted, with the reason on the record. */
export function interruptNodeJob(
  services: Pick<NodeJobExecutionServices, 'save' | 'now'>,
  job: NodeJob,
  reason: string,
): Promise<NodeJob> {
  return services.save({
    ...job,
    status: 'interrupted',
    phases: [...job.phases, { phase: 'interrupted', reason, at: services.now() }],
    outcome: { exitCode: null, signal: null, reason },
  });
}

/** The declaration the job was accepted under, still as it was, or the reason it is not. */
async function declarationForExecution(
  services: NodeJobExecutionServices,
  held: NodeJob,
): Promise<{ job: DeclaredNodeJob; argv: readonly string[] } | { interruption: string }> {
  let job: DeclaredNodeJob | undefined;
  try {
    job = (await services.declarations()).get(held.name);
  } catch {
    return {
      interruption: 'the job declarations are unavailable; execution is interrupted',
    };
  }
  if (job === undefined)
    return { interruption: `this node no longer declares a job named ${held.name}` };
  const resolved = resolveNodeJobArgv({ job, arguments: held.arguments });
  if (resolved.status !== 'ok') return { interruption: resolved.reason };
  /*
   * The declaration may have changed between the accept and here, and a job
   * resumed under a changed declaration is a different job wearing an old id.
   * The digest is what notices, and it refuses rather than running the new thing.
   */
  const digest = canonicalDigest({ command: job.command, argv: resolved.argv });
  if (digest !== held.argvDigest)
    return {
      interruption:
        'the declaration of this job changed after it was accepted, so resuming it would run something else under the same id',
    };
  return { job, argv: resolved.argv };
}

/** Run the job and settle it: succeeded, failed or cancelled, with what it said. */
async function runAndSettle(
  services: NodeJobExecutionServices,
  started: NodeJob,
  job: DeclaredNodeJob,
  argv: readonly string[],
  controller: AbortController,
): Promise<void> {
  const { store, now } = services;
  const jobId = started.jobId;
  const cancelledNow = async () =>
    controller.signal.aborted || (await store.get(jobId))?.cancelRequested === true;
  try {
    const outcome = await services.runner.run({
      jobId,
      command: job.command,
      argv,
      limits: job.limits,
      signal: controller.signal,
    });
    const cancelled = await cancelledNow();
    await services.save({
      ...started,
      cancelRequested: cancelled,
      status: cancelled ? 'cancelled' : outcome.exitCode === 0 ? 'succeeded' : 'failed',
      phases: [
        ...started.phases,
        { phase: 'finished', reason: outcome.reason, at: now() },
      ],
      outcome,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const cancelled = await cancelledNow();
    await services.save({
      ...started,
      cancelRequested: cancelled,
      status: cancelled ? 'cancelled' : 'failed',
      phases: [...started.phases, { phase: 'finished', reason, at: now() }],
      outcome: { exitCode: null, signal: null, reason },
    });
  } finally {
    services.controllers.delete(jobId);
  }
}

/*
 * The work itself, started and never awaited by the caller's request.
 *
 * That is the whole of «outlives the session»: the accept returns as soon as the
 * record is durable, and this continues against a controller held here rather
 * than against the request's signal. Tying it to the request signal is exactly
 * the defect the task named — the work dies with the terminal it was started
 * from.
 */
export async function executeNodeJob(
  services: NodeJobExecutionServices,
  jobId: string,
): Promise<void> {
  const { store, now } = services;
  const held = await store.get(jobId);
  if (held?.status !== 'accepted') return;
  const declared = await declarationForExecution(services, held);
  if ('interruption' in declared) {
    await interruptNodeJob(services, held, declared.interruption);
    return;
  }
  const controller = new AbortController();
  if ((await store.get(jobId))?.cancelRequested) {
    const reason = 'this job was cancelled before execution';
    await services.save({
      ...held,
      cancelRequested: true,
      status: 'cancelled',
      phases: [...held.phases, { phase: 'finished', reason, at: now() }],
      outcome: { exitCode: null, signal: null, reason },
    });
    return;
  }
  services.controllers.set(jobId, controller);
  const running = await services.save({
    ...held,
    status: 'running',
    phases: [...held.phases, { phase: 'started', reason: null, at: now() }],
  });
  await runAndSettle(services, running, declared.job, declared.argv, controller);
}
