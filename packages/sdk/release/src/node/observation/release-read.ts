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
import {
  type ObservationPageDraft,
  type ObservationPageScope,
  readObservationPage,
} from './release-read-page.ts';
import { readState, withObservationIndexLock } from './release-state.ts';
import type { ObservationIndexStateCache } from './release-state-cache.ts';
import type { IndexState } from './release-state-schema.ts';

type ObservationReadRequest = ReturnType<
  typeof NodeReleaseObservationReadInputSchema.parse
>;

export async function buildObservationPageFromState(input: {
  stateRoot: string;
  catalogFile: string;
  scope?: ObservationPageScope;
  state: IndexState;
  unknownKeys: readonly string[];
  request: ObservationReadRequest;
}): Promise<{
  page: ObservationPageDraft;
  notice: NodeReleaseObservationNotice | undefined;
}> {
  /*
   * Carried onto whatever this read returns, including a refusal: the
   * condition is a property of the state, not of this particular page, and an
   * operator chasing a silent lane needs to know that the state has a writer
   * this surface is too old to read completely.
   */
  const notice: NodeReleaseObservationNotice | undefined =
    input.unknownKeys.length > 0
      ? {
          kind: 'state-newer-than-reader',
          unknownKeys: [...input.unknownKeys],
        }
      : undefined;
  const page = await readObservationPage({
    stateRoot: input.stateRoot,
    catalogFile: input.catalogFile,
    ...(input.scope ? { scope: input.scope } : {}),
    state: input.state,
    request: input.request,
  });
  return { page, notice };
}

export function finalizeObservationPage(
  page: ObservationPageDraft,
  notice: NodeReleaseObservationNotice | undefined,
): NodeReleaseObservationPage {
  return NodeReleaseObservationPageSchema.parse(notice ? { ...page, notice } : page);
}

export function createNodeReleaseObservationReaders(
  stateRoot: string,
  catalogFile: string,
  scope?: { members: readonly ReleaseObservationIdentity[]; maxPageBytes: number },
  stateCache?: ObservationIndexStateCache,
) {
  const read = async (
    rawInput: unknown = {},
    signal?: AbortSignal,
  ): Promise<NodeReleaseObservationPage> =>
    withHostAppsCatalogLock(
      catalogFile,
      async () => {
        const request = NodeReleaseObservationReadInputSchema.parse(rawInput);
        const { page, notice } = await withObservationIndexLock(
          stateRoot,
          async () => {
            const loaded = stateCache
              ? await stateCache.loadForRead(stateRoot)
              : await readState(stateRoot);
            return buildObservationPageFromState({
              stateRoot,
              catalogFile,
              ...(scope ? { scope } : {}),
              state: loaded.state,
              unknownKeys: loaded.unknownKeys,
              request,
            });
          },
          signal,
        );
        return finalizeObservationPage(page, notice);
      },
      signal,
    );

  return {
    read,
    readReceipt: (rawInput: NodeReleaseReceiptReadInput, signal?: AbortSignal) =>
      readNodeReleaseReceipt(stateRoot, rawInput, signal, stateCache),
    readLog: (rawInput: NodeReleaseLogReadInput, signal?: AbortSignal) =>
      readNodeReleaseLog(stateRoot, rawInput, signal, stateCache),
  };
}
