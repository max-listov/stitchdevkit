import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  createManagedFileBoundary,
  ManagedFileError,
  writeFileAtomic,
} from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';

export const NodeSurfaceHoldSchema = z.strictObject({
  schema: z.literal('node-surface-hold/v1'),
  reason: z.string().min(1).max(512),
  heldAt: UtcInstantSchema,
  /** The version pinned by the hold, so a later reader knows what was frozen. */
  version: ReleaseVersionSchema.nullable(),
});
export type NodeSurfaceHold = z.infer<typeof NodeSurfaceHoldSchema>;

export function nodeSurfaceHoldPath(stateRoot: string): string {
  return path.join(path.resolve(stateRoot), 'surface-hold.json');
}

export class NodeSurfaceHoldReadError extends Error {
  constructor(
    readonly code: 'hold-invalid' | 'hold-unavailable',
    cause: unknown,
  ) {
    super(`surface hold verification refused: ${code}`, { cause });
    this.name = 'NodeSurfaceHoldReadError';
  }
}

export async function readNodeSurfaceHold(
  stateRoot: string,
): Promise<NodeSurfaceHold | null> {
  let raw: string;
  try {
    const boundary = await createManagedFileBoundary({
      root: stateRoot,
      maxReadBytes: 4096,
    });
    const source = await boundary.read('surface-hold.json', {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
    });
    raw = new TextDecoder('utf-8', { fatal: true }).decode(source.bytes);
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND') return null;
    throw new NodeSurfaceHoldReadError('hold-unavailable', error);
  }
  try {
    return NodeSurfaceHoldSchema.parse(JSON.parse(raw));
  } catch (error) {
    throw new NodeSurfaceHoldReadError('hold-invalid', error);
  }
}

async function writeJsonAtomically(target: string, value: unknown): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
}

/** Pin this node's surface until an operator says otherwise. */
export async function holdNodeSurface(input: {
  stateRoot: string;
  reason: string;
  version: string | null;
  now?: Date;
}): Promise<NodeSurfaceHold> {
  const hold = NodeSurfaceHoldSchema.parse({
    schema: 'node-surface-hold/v1',
    reason: input.reason,
    heldAt: (input.now ?? new Date()).toISOString(),
    version: input.version,
  });
  await writeJsonAtomically(nodeSurfaceHoldPath(input.stateRoot), hold);
  return hold;
}

export async function releaseNodeSurfaceHold(stateRoot: string): Promise<boolean> {
  const file = nodeSurfaceHoldPath(stateRoot);
  let held: NodeSurfaceHold | null;
  try {
    held = await readNodeSurfaceHold(stateRoot);
  } catch (error) {
    if (!(error instanceof NodeSurfaceHoldReadError) || error.code !== 'hold-invalid')
      throw error;
    const before = await lstat(file);
    const uid = process.geteuid?.();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      uid === undefined ||
      before.uid !== uid
    ) {
      throw new NodeSurfaceHoldReadError(
        'hold-unavailable',
        new Error('hold ownership is unproven'),
      );
    }
    // The explicit operator operation may remove an owned malformed regular hold.
    // Reading an invalid hold never lifts it.
    const after = await lstat(file);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new NodeSurfaceHoldReadError(
        'hold-unavailable',
        new Error('hold changed during release'),
      );
    }
    await rm(file);
    return true;
  }
  if (held === null) return false;
  await rm(nodeSurfaceHoldPath(stateRoot), { force: true });
  return true;
}
