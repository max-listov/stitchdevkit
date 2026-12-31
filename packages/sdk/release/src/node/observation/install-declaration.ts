import { z } from 'zod';
import {
  ReleaseLifecycleLibraryTransportSchema,
  ReleaseLifecycleTopicSchema,
} from '../../release/lifecycle-topic.ts';
import { NodeObservationServiceSchema } from './declaration.ts';

const NODE_ID_PLACE = '{nodeId}';

/**
 * Who reads the releases of a node, and where the node says that there is a new one: one file an operator
 * gives to `apps-install` on every node alike (`--node-observation-declaration`).
 *
 * Both halves were sections of the profile that somebody typed into each machine, so a node installed later
 * had neither, and its releases were seen by nobody until a person missed one. A half without the other is
 * the same gap, so the file has both. The topic names the node by `{nodeId}`: with the name written out, the
 * second node to take the file would publish under the name of the first.
 */
export const NodeObservationInstallSchema = z.strictObject({
  schema: z.literal('node-observation-install/v1'),
  observationService: NodeObservationServiceSchema,
  releaseLifecycle: z.strictObject({
    topic: z
      .string()
      .refine(
        (topic) =>
          topic.includes(NODE_ID_PLACE) &&
          ReleaseLifecycleTopicSchema.safeParse(topicOfNode(topic, 'node')).success,
        `the topic is a lowercase dotted name with ${NODE_ID_PLACE} where the node stands`,
      ),
    transport: ReleaseLifecycleLibraryTransportSchema,
  }),
});
export type NodeObservationInstall = z.infer<typeof NodeObservationInstallSchema>;

function topicOfNode(topic: string, nodeId: string): string {
  return topic.replaceAll(NODE_ID_PLACE, nodeId);
}

/** The sections of the profile of this node that the file stands for. */
export function observationProfileSections(
  declared: NodeObservationInstall,
  nodeId: string,
) {
  return {
    observationService: declared.observationService,
    releaseLifecycleTopic: topicOfNode(declared.releaseLifecycle.topic, nodeId),
    releaseLifecycleTransport: declared.releaseLifecycle.transport,
  };
}
