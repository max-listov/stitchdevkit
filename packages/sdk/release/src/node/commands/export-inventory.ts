import { readlinkSync } from 'node:fs';
import { lstat, readlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { presenceOf } from '../../../../src/index.ts';
import { parseNodeGenerationName } from '../update/dev-build.ts';
import {
  NODE_COMMANDS,
  nodeCommandPaths,
  nodeMutatingCommandNames,
  nodeReadCommandNames,
} from './commands.ts';

/**
 * What this node exports, said by the node.
 *
 * A node's read commands were installed and answering, and from outside the
 * lane looked unimplemented: the reader was refused by the transport's policy,
 * and a refusal by policy is indistinguishable from a node that has nothing to
 * offer unless somebody with a shell goes and looks. Measured on a live node —
 * four export commands installed and working, an allowlist naming one unrelated
 * command, and the consumer concluding the feed did not exist.
 *
 * Authorizing a remote caller is not this project's to do: the allowlist
 * belongs to the transport, and writing into another system's configuration is
 * the shape this codebase refuses everywhere else. What is this project's to do
 * is to stop being silent about what it offers — the names, which of them are
 * safe for a reader, and whether each is actually installed. An operator
 * opening a lane then copies an answer instead of inferring one, and a consumer
 * that cannot reach the lane can tell "not authorized" from "not there".
 */
const NodeExportEntrySchema = z.strictObject({
  command: z.string().min(1),
  effect: z.enum(['read', 'mutate']),
  path: z.string().min(1),
  /**
   * `installed` — a resolvable executable; `missing` — nothing at the path;
   * `unusable` — something is there and it is not an executable file, which
   * is a different problem from absence and used to read as absence.
   */
  status: z.enum(['installed', 'missing', 'unusable']),
  /** What the symlink resolves to, when it is one, so a stale link is visible. */
  target: z.string().min(1).nullable(),
});
type NodeExportEntry = z.infer<typeof NodeExportEntrySchema>;

export const NodeExportInventorySchema = z.strictObject({
  schema: z.literal('node-export-inventory/v1'),
  /**
   * Every command the engine declares, never a subset.
   *
   * A node with nothing installed reports each entry as `missing` rather than
   * reporting an empty list, so an empty `entries` is not a state this engine
   * produces. Said here rather than left to be discovered, because a reader
   * that has to distinguish "no inventory" from "empty inventory" is a reader
   * guessing at a version — which is the shape this whole surface exists to
   * remove.
   */
  entries: z.array(NodeExportEntrySchema).min(1),
  /** The names a remote reader needs authorized, ready to be copied. */
  readCommands: z.array(z.string().min(1)),
  /** The names that change this node, listed so they are not authorized by accident. */
  mutatingCommands: z.array(z.string().min(1)),
});
type NodeExportInventory = z.infer<typeof NodeExportInventorySchema>;

async function inspect(target: string): Promise<{
  status: NodeExportEntry['status'];
  target: string | null;
}> {
  /* Something at the path that cannot be inspected is not "nothing at the path": it is unusable. */
  const found = await presenceOf(() => lstat(target));
  if (found.status === 'absent') return { status: 'missing', target: null };
  if (found.status === 'unavailable') return { status: 'unusable', target: null };
  const link = found.value;
  const linked = link.isSymbolicLink() ? await presenceOf(() => readlink(target)) : null;
  const resolved = linked?.status === 'ok' ? linked.value : null;
  const absolute =
    resolved === null
      ? null
      : path.isAbsolute(resolved)
        ? resolved
        : path.resolve(path.dirname(target), resolved);
  const reached = await presenceOf(() => stat(target));
  if (reached.status === 'unavailable') return { status: 'unusable', target: absolute };
  const file = reached.status === 'ok' ? reached.value : null;
  /*
   * A dangling symlink is `missing` rather than `unusable`: nothing is there to
   * run, which is the same situation for a caller as an absent path, and the
   * link it points at is reported so the difference stays visible to a reader
   * who cares.
   */
  if (!file) return { status: 'missing', target: absolute };
  if (!file.isFile() || (file.mode & 0o111) === 0) {
    return { status: 'unusable', target: absolute };
  }
  return { status: 'installed', target: absolute };
}

/**
 * Which build of the surface this node is actually running.
 *
 * The node knew and never said. A fleet measured by hand held three different
 * versions with thirteen minor releases between the oldest and the newest, and
 * the only way to learn that was `ls` on each machine — so every fix reached a
 * consumer through a manual reinstall nobody was told to perform. The surface
 * answer carried the *contract* version, which is what a project needs in order
 * to run; this is the *build*, which is what an operator needs in order to see
 * that a node is behind.
 *
 * Read from the `current` link the installer publishes, because that is the
 * thing that actually decides which bytes run. Null rather than a guess when it
 * cannot be resolved: a node whose link is missing is not a node at version
 * zero.
 */
export async function readInstalledAppsVersion(
  libraryRoot: string,
): Promise<string | null> {
  const current = path.join(libraryRoot, 'current');
  let resolved: string;
  try {
    resolved = readlinkSync(current);
  } catch (error: unknown) {
    if (isMissing(error)) return null;
    throw error;
  }
  const name = path.basename(resolved);
  return parseNodeGenerationName(name)?.version ?? null;
}

/**
 * Read the inventory without running anything.
 *
 * Deliberately not by execution: two of these commands change what the node
 * owns, and a self-report that proves a command works by working it is a
 * self-report that retires a deployment to say that it could.
 */
export async function readNodeExportInventory(
  binRoot: string,
): Promise<NodeExportInventory> {
  const paths = nodeCommandPaths(binRoot);
  const entries: NodeExportEntry[] = [];
  for (const [key, entry] of Object.entries(NODE_COMMANDS)) {
    const target = paths[key];
    if (!target) throw new Error(`installed command has no path: ${entry.command}`);
    const observed = await inspect(target);
    entries.push(
      NodeExportEntrySchema.parse({
        command: entry.command,
        effect: entry.effect,
        path: target,
        status: observed.status,
        target: observed.target,
      }),
    );
  }
  return NodeExportInventorySchema.parse({
    schema: 'node-export-inventory/v1',
    entries: entries.sort((left, right) => left.command.localeCompare(right.command)),
    readCommands: nodeReadCommandNames(),
    mutatingCommands: nodeMutatingCommandNames(),
  });
}
