import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { createNodeJobOwner } from '../../node/job/node-job.ts';
import { createNodeJobRunner } from '../../node/job/node-job-runner.ts';
import { createFileNodeJobStore } from '../../node/job/node-job-store.ts';
import { createNodeJobEventHub } from '../target/events.ts';

/** The jobs of a node, wired only when it declared some. */
export async function createInstalledJobs(input: {
  profile: HostAppsProfile;
  loadJobs?: () => Promise<NonNullable<HostAppsProfile['jobs']>>;
  currentBoot: () => Promise<string>;
}) {
  const { currentBoot } = input;
  /*
   * The jobs, wired only when the node declared some.
   *
   * `recoverAll` runs here, at start, for the reason the whole thing exists: a job
   * in flight when the machine went down must come back as `interrupted` with the
   * reason, never as an absence. That is what a detached process cannot do, and it
   * is one of the two things — with rights fixed by declaration — that make a node
   * worth asking instead of a terminal.
   */
  const declaredJobs = input.profile.jobs ?? [];
  const jobEvents = createNodeJobEventHub();
  const jobOwner =
    declaredJobs.length === 0 && !input.loadJobs
      ? null
      : createNodeJobOwner({
          store: createFileNodeJobStore(input.profile.stateRoot),
          nodeId: input.profile.nodeId,
          bootId: currentBoot,
          declarations: declaredJobs,
          ...(input.loadJobs ? { loadDeclarations: input.loadJobs } : {}),
          runner: createNodeJobRunner({ stateRoot: input.profile.stateRoot }),
          onChange: (job) => jobEvents.publish(job),
        });
  if (jobOwner) await jobOwner.recoverAll();
  return jobOwner ? { owner: jobOwner, events: jobEvents } : null;
}
