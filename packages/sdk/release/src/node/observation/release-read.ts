import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { withHostAppsCatalogLock } from '../../host-apps/catalog.ts';
import type {
  NodeReleaseLogReadInput,
  NodeReleaseReceiptReadInput,
} from '../read/read-inputs.ts';
import {
  type NodeReleaseObservationNotice,
  type NodeReleaseObservationPage,
  NodeReleaseObservationPageSchema,
  NodeReleaseObservationReadInputSchema,
} from './release-contract.ts';
import { readNodeReleaseLog, readNodeReleaseReceipt } from './release-read-artifacts.ts';
import { readObservationPage } from './release-read-page.ts';
import { readState, withObservationIndexLock } from './release-state.ts';

export function createNodeReleaseObservationReaders(
  stateRoot: string,
  catalogFile: string,
  scope?: { members: readonly ReleaseObservationIdentity[]; maxPageBytes: number },
) {
  const read = async (
    rawInput: unknown = {},
    signal?: AbortSignal,
  ): Promise<NodeReleaseObservationPage> =>
    withHostAppsCatalogLock(
      catalogFile,
      async () => {
        const request = NodeReleaseObservationReadInputSchema.parse(rawInput);
        /*
         * Carried onto whatever this read returns, including a refusal: the
         * condition is a property of the state, not of this particular page, and an
         * operator chasing a silent lane needs to know that the state has a writer
         * this surface is too old to read completely.
         */
        let notice: NodeReleaseObservationNotice | undefined;
        const page = await withObservationIndexLock(
          stateRoot,
          async () => {
            const loaded = await readState(stateRoot);
            if (loaded.unknownKeys.length > 0) {
              notice = {
                kind: 'state-newer-than-reader',
                unknownKeys: loaded.unknownKeys,
              };
            }
            return readObservationPage({
              stateRoot,
              catalogFile,
              ...(scope ? { scope } : {}),
              state: loaded.state,
              request,
            });
          },
          signal,
        );
        return NodeReleaseObservationPageSchema.parse(
          notice ? { ...page, notice } : page,
        );
      },
      signal,
    );

  return {
    read,
    readReceipt: (rawInput: NodeReleaseReceiptReadInput, signal?: AbortSignal) =>
      readNodeReleaseReceipt(stateRoot, rawInput, signal),
    readLog: (rawInput: NodeReleaseLogReadInput, signal?: AbortSignal) =>
      readNodeReleaseLog(stateRoot, rawInput, signal),
  };
}
