import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  canonicalJson,
  GitShaSchema,
  mkdirExactMode,
  parseJsonOrNull,
  presenceOf,
} from '../../../../src/index.ts';

/**
 * The suite's own publications, on the node that produced them.
 *
 * The release lane carries deployments — `projectId × deploymentId ×
 * environment` with a runtime root, activated and verified by the engine. A
 * publication of the suite itself is none of those things: it has no runtime
 * root, no processes, no activation and no rollback target, and it runs an
 * entirely different state machine. So the one release a reader most wants to
 * see, the owner's own, was the one that appeared nowhere, and its evidence
 * lived only under a state root readable by root.
 *
 * It is deliberately *not* another kind of record in the deployment lane.
 * Publication stages are not deployment stages, and a new value in a shared
 * enum is a wrong value to every installed reader older than the change —
 * which is precisely the failure that killed the lane once already. A separate
 * registry with its own schema breaks no reader that never asks for it.
 *
 * A publication is written down whether it verified or not. The refusals are
 * the interesting half: a publication that stops at a boundary is the thing
 * nobody could see without reading files as root.
 */
const NodePublicationSchema = z.strictObject({
  version: z.string().min(1),
  candidateSha: GitShaSchema,
  channel: z.string().min(1),
  /** The state machine's own vocabulary, not a deployment's. */
  boundary: z.string().min(1),
  verified: z.boolean(),
  tagObject: z.string().nullable(),
  suiteDigest: z.string().nullable(),
  channelRevision: z.number().int().nonnegative().nullable(),
  sealedAt: z.string().min(1),
  recordedAt: z.string().min(1),
  /** Why it stopped, when it stopped. Empty is a publication that did not. */
  detail: z.string().optional(),
});
export type NodePublication = z.infer<typeof NodePublicationSchema>;

export const NodePublicationRegistrySchema = z.strictObject({
  schema: z.literal('node-publications/v1'),
  revision: z.number().int().nonnegative(),
  publications: z.array(NodePublicationSchema),
});
export type NodePublicationRegistry = z.infer<typeof NodePublicationRegistrySchema>;

const EMPTY: NodePublicationRegistry = {
  schema: 'node-publications/v1',
  revision: 0,
  publications: [],
};

/** How many publications the node keeps. A feed, not an archive. */
export const RETAINED_PUBLICATIONS = 50;

function nodePublicationRegistryFile(stateRoot: string): string {
  if (!path.isAbsolute(stateRoot)) throw new Error('node state root must be absolute');
  return path.join(stateRoot, 'runtime', 'publications.json');
}

export async function readNodePublications(
  stateRoot: string,
): Promise<NodePublicationRegistry> {
  const target = nodePublicationRegistryFile(stateRoot);
  /*
   * Only a missing file is an empty registry. A registry that exists and cannot be read is
   * unavailable: reading it as empty would let the next record overwrite the history and
   * restart the revision.
   */
  const read = await presenceOf(() => readFile(target, 'utf8'));
  if (read.status === 'absent') return EMPTY;
  if (read.status === 'unavailable')
    throw new Error(`node-publication-registry-unavailable: ${target}`, {
      cause: read.cause,
    });
  const parsed = NodePublicationRegistrySchema.safeParse(parseJsonOrNull(read.value));
  if (!parsed.success) throw new Error(`node-publication-registry-corrupt: ${target}`);
  return parsed.data;
}

/**
 * Record one publication, newest first, replacing the row for a version that is
 * being attempted again.
 *
 * Replacing rather than appending is what makes the feed readable: a version
 * retried after a corrected candidate has one outcome, not a pile of attempts
 * whose order a reader has to reconstruct.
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
