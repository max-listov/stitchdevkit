import path from 'node:path';
import { serviceDescriptorFromContract } from '@stitchwire/client';
import { LOG_FOLLOW_MAX_STREAM_BYTES } from '../../log-follow/policy.ts';
import { HOST_APPS_LOG_FOLLOW, nodeObservationContract } from './contract.ts';
import {
  NODE_OBSERVATION_MAX_INFLIGHT,
  NODE_OBSERVATION_MAX_RESPONSE_BYTES,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
  NODE_OBSERVATION_SERVICE_ROOT,
} from './policy.ts';

/**
 * Where the generated wire descriptor lands, named after the service it
 * describes.
 *
 * Beside the declaration that binds it rather than among the compiled node
 * surfaces, because the two files are read together by the node's wire agent and
 * neither is a command. The file name carries the service name so a renamed
 * service cannot silently overwrite the descriptor the previous name is still
 * being served from: the wire agent refuses a binding whose descriptor names a
 * different service, so one file for two names would have taken the old binding
 * down at the moment this installer ran.
 */
export const NODE_OBSERVATION_DESCRIPTOR_FILE = `${NODE_OBSERVATION_SERVICE_ROOT}/${NODE_OBSERVATION_SERVICE}.descriptor.json`;

/**
 * The same file, in the service root this platform actually uses.
 *
 * The resolver below builds from a Linux literal, and there is no Darwin literal
 * to add: a Mac keeps a node under the user's Application Support directory, so
 * the answer is not a constant but whatever `hostAppsPlatformPaths` resolved for
 * this node. The runtime owner has always been published this way, which is why
 * it is declared on both platforms; node observation was not, and the installer
 * handled the mismatch by publishing nothing on Darwin at all. The consequence
 * was measured from the other side: a Mac answered every other operation and
 * refused `node-plane-read` with `delivery: "not-dispatched"`, because the wire
 * agent had never been given this service — so a consumer reading node versions
 * saw the Mac as unknown while three Linux nodes answered.
 */
export function nodeObservationDescriptorFileIn(serviceRoot: string): string {
  return path.join(
    path.resolve(serviceRoot),
    `${NODE_OBSERVATION_SERVICE}.descriptor.json`,
  );
}

/** The contract defines the effects. Its stream frame also supplies the Wire response bound. */
export const NODE_OBSERVATION_DESCRIPTOR = serviceDescriptorFromContract(
  nodeObservationContract,
  {
    service: NODE_OBSERVATION_SERVICE,
    revision: NODE_OBSERVATION_REVISION,
    maxInflight: NODE_OBSERVATION_MAX_INFLIGHT,
    responseBytes: {
      ...Object.fromEntries(
        Object.keys(nodeObservationContract.endpoints).map((id) => [
          id,
          NODE_OBSERVATION_MAX_RESPONSE_BYTES,
        ]),
      ),
      'worktree-observe':
        nodeObservationContract.endpoints['worktree-observe'].stream.maxFrameBytes,
      [HOST_APPS_LOG_FOLLOW]: LOG_FOLLOW_MAX_STREAM_BYTES,
    },
  },
);
