#!/usr/bin/env bun

import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { parseFixedNodeReleaseArguments } from '../release/cli-arguments.ts';
import { describeNodeReleaseLifecycleBinding } from '../release/lifecycle-notifier.ts';
import { readNodeObservationSources } from './release-exporter.ts';

/**
 * What this node follows, and by which source.
 *
 * Two facts a node knew about itself and could not say. Which deployments it
 * watches — and by which of the two mutually displacing sources — was
 * discoverable only by reading the exporter, and two consumers independently
 * concluded there was a second, magical discovery path. And the kind of the
 * topic it publishes on: the lifecycle topic is episodic, so a node between
 * releases publishes nothing, which a monitor cannot tell from a broken lane.
 * Both were answered in conversation, which means the answer now lives at the
 * consumer instead of in what the consumer reads. The third is the same shape
 * again: whether a publication arrives on a topic or has to be asked for, which
 * decides whether a page learns of a release by itself or at its next read.
 */
export async function runNodeObservationSourcesRead(input: {
  args: string[];
  read?: typeof readNodeObservationSources;
  profile?: () => Promise<{
    nodeId: string;
    releaseLifecycleTopic?: string | undefined;
    releaseLifecycleTransport?:
      | {
          kind: 'stitchwire-events/v1';
          socketPath: string;
          timeoutMs: number;
          maxConcurrentNotifications: number;
        }
      | undefined;
  }>;
  write?: (value: string) => void;
}): Promise<void> {
  parseFixedNodeReleaseArguments(input.args, {});
  const sources = await (input.read ?? readNodeObservationSources)({});
  // tolerates: a profile that cannot be read; the node id is shown as null, which is informational.
  const profile = await (input.profile ?? (() => readHostAppsProfile({})))().catch(
    () => null,
  );
  (input.write ?? console.log)(
    JSON.stringify({
      schema: 'node-observation-sources/v1',
      nodeId: profile?.nodeId ?? null,
      topic: profile?.releaseLifecycleTopic
        ? {
            name: profile.releaseLifecycleTopic,
            /*
             * A publisher exists for the duration of a release and not
             * otherwise, so silence is the resting state and never a fault.
             */
            kind: 'episodic',
            binding: await describeNodeReleaseLifecycleBinding(profile),
          }
        : null,
      sources: sources.map((source) => ({
        identity: source.identity,
        runtimeRoot: source.runtimeRoot,
        membership: source.membership,
        accepted: source.accepted,
        active: source.active,
        ownerCursor: source.ownerCursor,
        /* How a reader learns of a change here: the lane pushes on the topic. */
        delivery: 'pushed',
      })),
      /*
       * The publication ledger, and how a reader learns it moved — which is: by
       * asking. A publication is written by a standalone command from whatever
       * pipeline published, and that command has no bus to hand a notification
       * to: the deployment lane's notifier is a function the release runner
       * injects in its own process, and a publication has no such process.
       *
       * Saying so is the point. A consumer asked whether publications arrive on
       * a topic or are polled, and the answer existed only in this source — so
       * the answer lived in a conversation instead of in what the consumer
       * reads, which is the shape being removed everywhere else here.
       */
      publications: {
        command: 'publication-runs-read',
        delivery: 'polled',
        detail:
          'a publication is recorded by a standalone command with no bus to notify; read it by cursor',
      },
    }),
  );
}

if (import.meta.main)
  await runNodeCommandMain('node-observation-sources-read', () =>
    runNodeObservationSourcesRead({ args: Bun.argv.slice(2) }),
  );
