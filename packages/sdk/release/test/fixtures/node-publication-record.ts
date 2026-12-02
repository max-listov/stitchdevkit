import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import type { z } from 'zod';
import { canonicalJson, mkdirExactMode } from '../../../src/index.ts';
import {
  type NodePublicationRegistry,
  NodePublicationRegistrySchema,
  NodePublicationSchema,
  nodePublicationRegistryFile,
  readNodePublications,
} from '../../src/node/release/publication-registry.ts';

export type NodePublication = z.infer<typeof NodePublicationSchema>;

/** How many publications the feed kept. */
export const RETAINED_PUBLICATIONS = 50;

/**
 * A row of the node's publication feed, written the way the retired owner release wrote it:
 * newest first, a retried version replacing its row. Nothing in DevKit writes the feed any more; a
 * node keeps what was written and its readers are proved against rows like these.
 */
export async function recordNodePublication(input: {
  stateRoot: string;
  publication: NodePublication;
}): Promise<NodePublicationRegistry> {
  const current = await readNodePublications(input.stateRoot);
  const publications = [
    NodePublicationSchema.parse(input.publication),
    ...current.publications.filter(
      (entry) => entry.version !== input.publication.version,
    ),
  ].slice(0, RETAINED_PUBLICATIONS);
  const next = NodePublicationRegistrySchema.parse({
    schema: 'node-publications/v1',
    revision: current.revision + 1,
    publications,
  });
  const target = nodePublicationRegistryFile(input.stateRoot);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${canonicalJson(next)}\n`, { mode: 0o644 });
  return next;
}
