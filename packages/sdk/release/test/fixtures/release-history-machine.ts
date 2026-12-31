import path from 'node:path';
import { LOCAL_API_VERSION, type WireClient } from '@stitchwire/client';
import { z } from 'zod';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../../src/node/observation/policy.ts';
import { createNodeObservationWireDelivery } from '../../src/node/observation/wire-client.ts';
import { readReleaseHistoryPage } from '../../src/node/read/node-contract-client.ts';
import {
  createNodeReadOnlyClient,
  type NodeReadOnlyClient,
} from '../../src/node/read/read-only-client.ts';
import { startResidentNodeReadService } from '../../src/node/resident/node-read-service.ts';
import type {
  NodeReleaseHistoryPage,
  NodeReleaseHistoryReadInput,
  TransferredRelease,
} from '../../src/release-history/contract.ts';
import { readNodeReleases } from '../../src/release-history/read.ts';
import { acceptTransferredReleases } from '../../src/release-history/transfer.ts';

const tempRoot = temporaryRoots();
export const at = (minute: number): string =>
  new Date(Date.UTC(2026, 9, 10, 9, minute)).toISOString();

/** A publication of the machine `node-1`, begun at `minute`. */
export const release = (
  minute: number,
  more: Partial<TransferredRelease> = {},
): TransferredRelease => ({
  id: crypto.randomUUID(),
  kind: 'publication',
  identity: {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'kit',
    registry: 'npm',
    packageName: 'kit',
  },
  version: `1.0.${minute}`,
  tag: null,
  sha: 'a'.repeat(40),
  previousSha: null,
  command: null,
  attemptNumber: null,
  outcome: 'verified',
  stage: null,
  reason: null,
  actor: null,
  startedAt: at(minute),
  updatedAt: at(minute),
  finishedAt: at(minute),
  durationMs: 1,
  stages: [],
  availability: null,
  timing: null,
  migrations: null,
  recovery: null,
  commitSubject: null,
  purpose: null,
  contents: [
    { unit: 'kit', version: `1.0.${minute}`, summary: `change ${minute}`, notes: null },
  ],
  workItems: [],
  nodeId: 'node-1',
  ...more,
});
export const deployed: Partial<TransferredRelease> = {
  kind: 'deployment',
  identity: {
    schemaVersion: 1,
    projectId: 'shop',
    deploymentId: 'shop-web',
    environment: 'production',
  },
};

/** Put releases into the history of `node-1` as its own. */
export const keep = (root: string, records: TransferredRelease[]) =>
  acceptTransferredReleases(
    { records, from: 'the old keeper' },
    { root, ownNames: ['node-1'] },
  );

const never = async (): Promise<never> => {
  throw new Error('this reader answers for the release history only');
};

/** A reader on another machine: every answer comes through the service a node gives to StitchWire. */
export async function machine(options: { maxBytes?: number; adds?: object } = {}) {
  const base = await tempRoot('release-history-wire-');
  const root = path.join(base, 'release-history');
  const service = await startResidentNodeReadService({
    socketPath: path.join(base, 'resident.sock'),
    httpSocketPath: path.join(base, 'observation.sock'),
    handlers: {
      snapshot: never,
      failures: never,
      targets: never,
      observations: never,
      plane: never,
      ports: never,
      routes: never,
      databases: never,
      receipt: never,
      log: never,
      nodeReleaseHistory: (question) => readNodeReleases(question, root, options),
    },
  });
  const wire: Pick<WireClient, 'invokeService' | 'stream'> = {
    stream: () => {
      throw new Error('a page is not a stream');
    },
    invokeService: async (call) => {
      const reply = await fetch(`http://node.invalid${NODE_OBSERVATION_INGRESS_PATH}`, {
        unix: service.httpSocketPath,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          v: 1,
          id: crypto.randomUUID(),
          caller: 'phone',
          service: NODE_OBSERVATION_SERVICE,
          revision: NODE_OBSERVATION_REVISION,
          operation: call.operation,
          payload: call.payload,
        }),
      });
      const body = z
        .looseObject({ result: z.looseObject({}).optional() })
        .parse(await reply.json());
      return {
        v: LOCAL_API_VERSION,
        traceId: crypto.randomUUID(),
        outcome: {
          status: 'response',
          delivery: 'received',
          httpStatus: reply.status,
          payload: JSON.stringify(
            body.result && options.adds
              ? { ...body, result: { ...body.result, ...options.adds } }
              : body,
          ),
        },
      };
    },
  };
  const client: NodeReadOnlyClient = createNodeReadOnlyClient({
    delivery: createNodeObservationWireDelivery({ target: 'node-1', client: wire }),
  });
  return {
    root,
    wire,
    ask: async (
      question: NodeReleaseHistoryReadInput,
    ): Promise<NodeReleaseHistoryPage> => {
      const answer = await readReleaseHistoryPage(client, question);
      if (answer.status !== 'ok') throw new Error(JSON.stringify(answer));
      return answer.data;
    },
    [Symbol.asyncDispose]: () => service.close(),
  };
}
