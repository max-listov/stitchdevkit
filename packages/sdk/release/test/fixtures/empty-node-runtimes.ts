import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import {
  inspectNodeRuntimes,
  type NodeRuntimesReport,
} from '../../src/runtime/node-runtime-inventory.ts';

const roots = temporaryRoots();

/**
 * Real read-only runtime-store inspection over an empty temporary state root so doctor
 * unit tests never depend on the host node's `/var/lib/stitchdevkit/apps` permissions.
 */
export async function emptyNodeRuntimes(): Promise<NodeRuntimesReport> {
  const stateRoot = await roots('empty-node-runtimes-');
  return inspectNodeRuntimes(stateRoot);
}
