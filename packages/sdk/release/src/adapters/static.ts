import path from 'node:path';
import type { ReleaseProcessSupervisor } from '../contract/adapters.ts';
import { STATIC_SUPERVISOR_ID } from '../contract/static-site-contract.ts';
import {
  adoptDeploymentAccess,
  assertDeploymentAccessToolsAvailable,
  restoreDeploymentAccess,
} from '../engine/deployment-access.ts';

/**
 * The supervisor of a release that runs nothing: a directory of ready files a node serves.
 *
 * It exists so that such a release is an ordinary one. The engine asks a supervisor four things —
 * what runs now, what to do with each process, to do it, and whether the result is healthy — and
 * for files every answer is the empty one, except the act itself: the canonical release link is
 * switched, once, and that switch is the whole activation. Everything around it is the engine's
 * and stays as it is for a process: the sealed manifest, the node's routes, the probes after the
 * switch, the return to the release before when a probe refuses, retention.
 *
 * The node serves the directory through that link, so a request after the switch is answered from
 * the new release and one before it from the old, with nothing restarted in between.
 */
export function createStaticSupervisor(): ReleaseProcessSupervisor {
  return {
    id: STATIC_SUPERVISOR_ID,
    preflightAccess() {
      assertDeploymentAccessToolsAvailable();
    },
    /*
     * A first release that fails its verification has nothing before it to return to, and no
     * process was captured that could be restored: the answer is that there is nothing of this
     * supervisor's to put back, which lets the engine restore the routes the release replaced
     * and take the link away. A site that never passed its probe is then served by nobody.
     */
    async recoverInitial() {
      return true;
    },
    async inspect() {
      return {};
    },
    async plan() {
      return {};
    },
    /*
     * The deployment's barrier is its owner's group alone, as for root units, and the readers it
     * names — the web server that serves the files — are let across the runtime root. Given with
     * the switch, so a release that never switches changes nobody's access.
     */
    async activate(context, input) {
      if (input.sameRelease) return { actions: {}, after: {}, observation: 'complete' };
      const previous = await adoptDeploymentAccess(
        path.dirname(context.currentLink),
        process.getgid?.() ?? 0,
        context.project.deploymentReaders,
      );
      try {
        await input.switchCurrent();
      } catch (error) {
        await restoreDeploymentAccess(previous);
        throw error;
      }
      return { actions: {}, after: {}, observation: 'complete' };
    },
    /* Nothing runs, so nothing can be unhealthy here: what is served is judged by the probes. */
    async assertHealthy() {},
  };
}
