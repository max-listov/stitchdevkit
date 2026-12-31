import path from 'node:path';
import { createWireClient, type WireClient } from '@stitchwire/client';
import { CodedError } from '../../../../src/coded-error.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { releaseHistoryRoot } from '../../release-history/read.ts';
import {
  loseReleasesOf,
  type ReadOtherHistory,
  type TakenReleases,
  takeReleases,
} from '../../release-history/take.ts';
import { takeReleasesOnSignal } from '../../release-history/take-on-signal.ts';
import {
  knownNamesOfThisNode,
  type ReleaseHistoryPlace,
} from '../../release-history/transfer.ts';
import { createNodeObservationWireDelivery } from '../observation/wire-client.ts';
import { readReleaseHistoryPage } from '../read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../read/read-only-client.ts';
import { resolveWireAgentSocket } from '../service/wire-agent-socket.ts';
import { createFittingWireClient } from '../service/wire-client-socket.ts';
import { readNodeSettings } from '../settings/node-settings.ts';
import { NODE_SETTINGS_FILE } from '../settings/places.ts';

const ANSWER_MS = 30_000;

const connect = async (): Promise<WireClient> =>
  await createFittingWireClient(
    {
      socketPath: await resolveWireAgentSocket(),
      timeoutMs: ANSWER_MS,
      openTimeoutMs: 5_000,
    },
    'release-history-wire',
    createWireClient,
  );

/** The history of `node` over the service every node gives to StitchWire. */
export function otherHistoryOver(
  wire: Pick<WireClient, 'invokeService' | 'stream'>,
  node: string,
): ReadOtherHistory {
  const client = createNodeReadOnlyClient({
    delivery: createNodeObservationWireDelivery({ client: wire, target: node }),
    timeoutMs: ANSWER_MS,
  });
  return async (question) => {
    const answer = await readReleaseHistoryPage(client, question);
    if (answer.status === 'ok') return answer.data;
    throw new CodedError(
      'release-history-not-answered',
      `release-history-not-answered: ${node}: ${JSON.stringify(answer)}`,
    );
  };
}

/** The machines whose releases this one keeps, and the topic of each: the setting `take-releases-from`. */
async function settingReader(): Promise<{
  readonly file: string;
  readonly nodes: () => Readonly<Record<string, string>>;
}> {
  const directory = path.dirname(await resolveHostAppsProfileFile({}));
  return {
    file: path.join(directory, NODE_SETTINGS_FILE),
    nodes: () =>
      readNodeSettings(directory, (settings) => settings['take-releases-from']),
  };
}

export interface TakenFromNodes {
  readonly schema: 'release-history-taken/v1';
  readonly nodes: readonly (
    | TakenReleases
    | { readonly node: string; readonly why: string }
  )[];
}

/** Read the named machines now, or every one of the setting. One that does not answer does not stop the others. */
export async function takeReleasesNow(
  input: {
    nodes?: readonly string[];
    place?: ReleaseHistoryPlace;
    connect?: () => Promise<Pick<WireClient, 'close' | 'invokeService' | 'stream'>>;
  } = {},
): Promise<TakenFromNodes> {
  const nodes = input.nodes ?? Object.keys((await settingReader()).nodes());
  const taken: (TakenReleases | { node: string; why: string })[] = [];
  if (nodes.length > 0) {
    const root = input.place?.root ?? releaseHistoryRoot();
    const ownNames = input.place?.ownNames ?? (await knownNamesOfThisNode());
    const wire = await (input.connect ?? connect)();
    try {
      for (const node of nodes)
        try {
          const read = otherHistoryOver(wire, node);
          taken.push(await takeReleases({ root, ownNames, node, read }));
        } catch (error) {
          await loseReleasesOf(root, node);
          taken.push({
            node,
            why: error instanceof Error ? error.message : String(error),
          });
        }
    } finally {
      wire.close();
    }
  }
  return { schema: 'release-history-taken/v1', nodes: taken };
}

/** Go on taking them for as long as the service of the node lives. */
export async function keepOtherReleases(
  lifetime: AbortSignal,
  root: string,
): Promise<void> {
  const { file, nodes } = await settingReader();
  takeReleasesOnSignal(lifetime, {
    nodes,
    settingFiles: [file],
    connect,
    take: async (node, wire) =>
      await takeReleases({
        root,
        ownNames: await knownNamesOfThisNode(),
        node,
        read: otherHistoryOver(wire, node),
      }),
    lost: (node) => loseReleasesOf(root, node),
  });
}
