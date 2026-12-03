import path from 'node:path';
import { z } from 'zod';
import {
  BoundedFileReadError,
  readBoundedRegularFileOrNull,
} from '../../../src/bounded-file.ts';
import { describeFailure } from '../terminal/failure-text.ts';

/**
 * The zone mark of a machine, relative to its root: one word, `inner` or `outer`.
 *
 * An inner node is a machine only its owner enters; an outer node is one others enter too. The
 * zone is assigned by the owner and written onto the machine when it joins the fleet, so the
 * mark is shared by every tool on it and DevKit keeps no file of its own for the same fact.
 */
export const NODE_ZONE_FILE = 'etc/stitch/zone';

export const NodeZoneSchema = z.enum(['inner', 'outer']);
export type NodeZone = z.infer<typeof NodeZoneSchema>;

/** One word and a newline at most; anything longer is not a zone mark. */
const NODE_ZONE_MAX_BYTES = 64;

export type NodeZoneRefusalCode =
  | 'node-zone-missing'
  | 'node-zone-invalid'
  | 'node-zone-unreadable';

/** A zone that could not be read. A machine without a zone is refused, never taken for an inner one. */
export class NodeZoneRefusal extends Error {
  constructor(
    readonly code: NodeZoneRefusalCode,
    readonly file: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'NodeZoneRefusal';
  }
}

/** Where the zone mark of the machine under `targetRoot` lives. */
export function nodeZoneFile(targetRoot = '/'): string {
  return path.join(path.resolve(targetRoot), NODE_ZONE_FILE);
}

/**
 * The zone of the machine under `targetRoot` (the machine itself by default).
 *
 * The mark is read as a regular file, never through a link, and must hold exactly one of the two
 * words; a trailing newline is allowed. Absent, empty, unknown or unreadable, it is a refusal
 * that names the file and why, because a default here would silently make an outer node inner.
 */
export async function readNodeZone(
  input: { targetRoot?: string } = {},
): Promise<{ zone: NodeZone; file: string }> {
  const file = nodeZoneFile(input.targetRoot);
  let text: string | null;
  try {
    text = await readBoundedRegularFileOrNull(file, NODE_ZONE_MAX_BYTES);
  } catch (cause) {
    if (cause instanceof BoundedFileReadError)
      throw new NodeZoneRefusal(
        'node-zone-invalid',
        file,
        `${file} is empty, too long or not a regular file; it holds one word, inner or outer`,
      );
    throw new NodeZoneRefusal(
      'node-zone-unreadable',
      file,
      `${file}: ${describeFailure(cause)}`,
    );
  }
  if (text === null)
    throw new NodeZoneRefusal(
      'node-zone-missing',
      file,
      `${file} is absent; the machine's zone (inner or outer) is assigned by its owner and written there`,
    );
  const word = text.endsWith('\n') ? text.slice(0, -1) : text;
  const zone = NodeZoneSchema.safeParse(word);
  if (!zone.success)
    throw new NodeZoneRefusal(
      'node-zone-invalid',
      file,
      `${file} holds ${JSON.stringify(word.slice(0, NODE_ZONE_MAX_BYTES))}; expected one word, inner or outer`,
    );
  return { zone: zone.data, file };
}

/** An outer node asked to call another node through the wire. */
export class OuterNodeCallRefusal extends Error {
  constructor(
    readonly operation: string,
    readonly file: string,
  ) {
    super(
      `${operation}-outer-node-refused: ${file} says outer; an outer node answers the inner nodes and publishes its own topic, and calls no other node through the wire`,
    );
    this.name = 'OuterNodeCallRefusal';
  }
}

/**
 * Before this machine calls another node through the wire: refused on an outer node, and on a
 * machine without a zone, before anything is sent. A call to the machine's own node is not a call
 * to another one and does not come here.
 */
export async function assertMayCallAnotherNode(input: {
  operation: string;
  readZone?: typeof readNodeZone;
}): Promise<void> {
  const { zone, file } = await (input.readZone ?? readNodeZone)();
  if (zone === 'outer') throw new OuterNodeCallRefusal(input.operation, file);
}
