import path from 'node:path';
import { z } from 'zod';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

/**
 * The bytes of an accepted candidate, file by file: each release file's path, relative to the
 * root it was read from, and the sha256 of its bytes. A consumer records it when it accepts a
 * candidate and compares the files it is about to publish against it, so what ships is what was
 * accepted, named file by file when it is not.
 */
const RelativeFileSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !path.isAbsolute(value) &&
      path.posix.normalize(value) === value &&
      !value.startsWith('../') &&
      value !== '.' &&
      value !== '..',
    'a candidate file is a normalised path relative to its root',
  );

export const CandidateBytesSchema = z.strictObject({
  schema: z.literal('candidate-bytes/v1'),
  files: z.record(RelativeFileSchema, Sha256HexSchema),
});
export type CandidateBytes = z.infer<typeof CandidateBytesSchema>;

export type CandidateBytesDifference = {
  file: string;
  /** `changed`: other bytes; `missing`: accepted, not published; `unexpected`: published, not accepted. */
  reason: 'changed' | 'missing' | 'unexpected';
};

export type CandidateBytesVerdict =
  | { status: 'no-candidate' }
  | { status: 'differs'; differences: CandidateBytesDifference[] }
  | { status: 'match'; files: number };

/** The bytes of `files` under `root`, as a candidate records them. */
export async function recordCandidateBytes(input: {
  root: string;
  files: readonly string[];
}): Promise<CandidateBytes> {
  const files: Record<string, string> = {};
  for (const file of [...input.files].sort())
    files[RelativeFileSchema.parse(file)] = await fileSha256(path.join(input.root, file));
  return CandidateBytesSchema.parse({ schema: 'candidate-bytes/v1', files });
}

/**
 * Whether the release files under `root` are the accepted candidate's bytes. No candidate, or a
 * candidate that names no file, is `no-candidate`: having nothing to compare with is never a match.
 */
export async function compareWithCandidate(input: {
  candidate: CandidateBytes | null;
  root: string;
  files: readonly string[];
}): Promise<CandidateBytesVerdict> {
  if (input.candidate === null) return { status: 'no-candidate' };
  const accepted = CandidateBytesSchema.parse(input.candidate).files;
  if (Object.keys(accepted).length === 0) return { status: 'no-candidate' };
  const published = await recordCandidateBytes({ root: input.root, files: input.files });
  const differences: CandidateBytesDifference[] = [];
  for (const [file, sha256] of Object.entries(accepted)) {
    const actual = published.files[file];
    if (actual === undefined) differences.push({ file, reason: 'missing' });
    else if (actual !== sha256) differences.push({ file, reason: 'changed' });
  }
  for (const file of Object.keys(published.files))
    if (!(file in accepted)) differences.push({ file, reason: 'unexpected' });
  differences.sort((left, right) => left.file.localeCompare(right.file));
  return differences.length === 0
    ? { status: 'match', files: Object.keys(accepted).length }
    : { status: 'differs', differences };
}
