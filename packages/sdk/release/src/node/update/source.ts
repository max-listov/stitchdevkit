import { CommandBoundError } from '../../../../src/command-error.ts';
import { NODE_UPDATE_TRANSFER_TIMEOUT_MS, type NodeUpdateSource } from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { copyHttpNodeUpdateSource } from './source-http.ts';
import { copyLocalNodeUpdateSource } from './source-local.ts';
import { copyRemoteNodeUpdateSource } from './source-ssh.ts';

export type SignedOriginNodeUpdateSource = Exclude<
  NodeUpdateSource,
  { kind: 'github-releases' }
>;

/** A temporary selected store isolates check and install from a moving producer head. */
export async function freezeNodeUpdateSource(input: {
  source: NodeUpdateSource;
  destination: string;
  publicKeyPem: string;
  signal?: AbortSignal;
  now?: Date;
}) {
  input.signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(
    input.source.timeoutMs ?? NODE_UPDATE_TRANSFER_TIMEOUT_MS,
  );
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  try {
    switch (input.source.kind) {
      case 'ssh':
        return await copyRemoteNodeUpdateSource({
          ...input,
          source: input.source,
          signal,
        });
      case 'http':
        return await copyHttpNodeUpdateSource({ ...input, source: input.source, signal });
      case 'local':
        return await copyLocalNodeUpdateSource({
          ...input,
          source: input.source,
          signal,
        });
      case 'github-releases':
        throw new NodeUpdateRefusal('source-verification', {
          qualifier: 'unsupported-origin-source',
        });
    }
  } catch (error) {
    if (deadline.aborted && !input.signal?.aborted)
      throw new NodeUpdateRefusal('transfer-timeout', { cause: error });
    if (error instanceof CommandBoundError)
      throw new Error(
        error.code === 'timeout'
          ? 'node-update-transfer-timeout'
          : 'node-update-transfer-output-limit',
        { cause: error },
      );
    throw error;
  }
}
