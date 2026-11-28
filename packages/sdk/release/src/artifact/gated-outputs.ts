import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import { canonicalDigest } from '../../../src/index.ts';

/**
 * The bytes of the outputs a gate run vouches for, as one digest.
 *
 * Evidence that gates ran named the tree they ran in and nothing about its content, so the files
 * could change in that tree after the run and the packer then wrote a receipt for the changed
 * bytes. The run now digests the outputs it is asked to vouch for when it ends, and the packer
 * digests them again around its copy: a byte that moved in between is a refusal, not a receipt.
 *
 * Links are followed, as the packer's copy follows them, so the digest is of what is packed.
 * An output that is absent is recorded as absent, so a run on a tree that never built one
 * still says so and the packer names the missing output when it copies.
 */
export async function gatedOutputsDigest(
  root: string,
  outputs: readonly string[],
): Promise<string> {
  const files: Array<
    { path: string; sha256: string; bytes: number } | { path: string; absent: true }
  > = [];
  const visit = async (relative: string): Promise<void> => {
    const absolute = path.join(root, relative);
    const found = await statOrNull(absolute);
    /* An output that is not there is part of the answer; the packer names it when it copies. */
    if (found === null) {
      files.push({ path: relative, absent: true });
      return;
    }
    if (found.isDirectory()) {
      for (const name of (await readdir(absolute)).sort())
        await visit(path.join(relative, name));
      return;
    }
    if (!found.isFile()) throw new Error(`gated-output-not-a-file: ${relative}`);
    const bytes = await readFile(absolute);
    files.push({
      path: relative,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    });
  };
  for (const output of [...new Set(outputs)].sort()) await visit(output);
  return canonicalDigest(files);
}
