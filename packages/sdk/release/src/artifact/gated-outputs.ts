import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalDigestForRelease } from '../release/canonical-json-refusal.ts';
import {
  assertArtifactSymlinkAllowed,
  findSymlinkAncestor,
  formatPortableSymlinkRefusal,
} from './artifact-symlinks.ts';
import { walkOutputTree } from './output-tree-walk.ts';
import {
  assertPortableArtifactFileBudget,
  PORTABLE_ARTIFACT_MAX_FILES,
} from './portable-artifact-limits.ts';

/**
 * The bytes of the outputs a gate run vouches for, as one digest.
 *
 * Evidence that gates ran named the tree they ran in and nothing about its content, so the files
 * could change in that tree after the run and the packer then wrote a receipt for the changed
 * bytes. The run now digests the outputs it is asked to vouch for when it ends, and the packer
 * digests them again around its copy: a byte that moved in between is a refusal, not a receipt.
 *
 * Relative symlinks whose targets remain inside the declared outputs are recorded by their link
 * target without dereferencing, preserving isolated package layouts (such as Next standalone under
 * Bun's isolated linker); absolute or escaping symlinks are refused with guidance to use
 * `build-in-place`. Entry counts are checked against `PORTABLE_ARTIFACT_MAX_FILES` before any file
 * is read or hashed.
 */
export async function gatedOutputsDigest(
  root: string,
  outputs: readonly string[],
): Promise<string> {
  const declaredOutputs = [...new Set(outputs)].sort();
  for (const output of declaredOutputs) {
    const ancestor = await findSymlinkAncestor({ relativePath: output, root });
    if (ancestor !== null) {
      throw new Error(
        formatPortableSymlinkRefusal({
          linkPath: output,
          reason: 'symlink-ancestor',
          ancestor,
        }),
      );
    }
  }

  const discovered: Array<
    | { kind: 'file'; path: string }
    | { kind: 'symlink'; path: string; target: string }
    | { kind: 'absent'; path: string }
  > = [];
  const countedPaths: string[] = [];

  const { truncated } = await walkOutputTree({
    root,
    startPaths: declaredOutputs,
    maxEntries: PORTABLE_ARTIFACT_MAX_FILES,
    allowAbsent: true,
    onEntry: async (entry) => {
      /* An output that is not there is part of the answer; the packer names it when it copies. */
      if (entry.kind === 'absent') {
        discovered.push({ kind: 'absent', path: entry.path });
        return;
      }
      if (entry.kind === 'special') {
        throw new Error(`gated-output-not-a-file: ${entry.path}`);
      }
      if (entry.kind === 'symlink') {
        await assertArtifactSymlinkAllowed({
          linkPath: entry.path,
          target: entry.target,
          root,
          declaredOutputs,
        });
        countedPaths.push(entry.path);
        discovered.push({ kind: 'symlink', path: entry.path, target: entry.target });
        return;
      }
      countedPaths.push(entry.path);
      discovered.push({ kind: 'file', path: entry.path });
    },
  });

  assertPortableArtifactFileBudget(countedPaths, {
    maxFiles: PORTABLE_ARTIFACT_MAX_FILES,
    outputs: declaredOutputs,
    truncated,
  });

  const files: Array<
    | { path: string; sha256: string; bytes: number }
    | { path: string; symlink: string }
    | { path: string; absent: true }
  > = [];
  for (const entry of discovered) {
    if (entry.kind === 'absent') {
      files.push({ path: entry.path, absent: true });
      continue;
    }
    if (entry.kind === 'symlink') {
      files.push({ path: entry.path, symlink: entry.target });
      continue;
    }
    const bytes = await readFile(path.join(root, entry.path));
    files.push({
      path: entry.path,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    });
  }
  return canonicalDigestForRelease(files, { subject: 'gated-outputs file list' });
}
