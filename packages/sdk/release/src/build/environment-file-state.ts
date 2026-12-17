import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

/**
 * What a deployment's environment file held, said without saying it: the SHA-256 of its bytes, or
 * `absent` when there is no file at the path. Never a value, never a name: the file holds secrets,
 * and a digest is enough to tell that it changed.
 */
export const EnvironmentFileStateSchema = z.union([Sha256HexSchema, z.literal('absent')]);
export type EnvironmentFileState = z.infer<typeof EnvironmentFileStateSchema>;

/**
 * The environment file a build of an output saw. `not-linked` is a build that had no link to the
 * file in its tree — a portable artifact, or bytes delivered from elsewhere — so no change of the
 * file can have reached what it produced.
 */
export const OutputEnvironmentFileSchema = z.union([
  EnvironmentFileStateSchema,
  z.literal('not-linked'),
]);
export type OutputEnvironmentFile = z.infer<typeof OutputEnvironmentFileSchema>;

/** The environment file of each output, keyed by the output's path in the release root. */
export const OutputEnvironmentFileMapSchema = z.record(
  z.string().min(1),
  OutputEnvironmentFileSchema,
);
export type OutputEnvironmentFileMap = z.infer<typeof OutputEnvironmentFileMapSchema>;

/** Reads the state of the file at `file`; a file that exists and cannot be read is an error. */
export async function readEnvironmentFileState(
  file: string,
): Promise<EnvironmentFileState> {
  const bytes = await orNullWhenAbsent(() => readFile(file));
  return bytes === null ? 'absent' : sha256Hex(bytes);
}
