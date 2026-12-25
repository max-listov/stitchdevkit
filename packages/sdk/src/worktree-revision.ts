import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from './canonical-json.ts';
import { commandText, runFiniteCommand } from './command.ts';
import { orNullWhenAbsent } from './fs-presence.ts';
import { isolatedGitEnvironment } from './git-environment.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

const QUERY_TIMEOUT_MS = 10_000;
const LISTING_MAX_BYTES = 64 * 1_024 * 1_024;
/** Changed files are read to be compared; a tree with more than this in them is not judged. */
const CHANGED_MAX_BYTES = 256 * 1_024 * 1_024;

export const WorktreeRevisionSchema = z.object({
  /** The commit the working tree stood on; `null` before the first one. */
  commit: GitShaSchema.nullable(),
  /**
   * A digest of the files themselves, tracked and untracked, whatever is staged or committed: two
   * equal ones are the same code, also when it was committed in between. `null` when it was not taken.
   */
  tree: Sha256HexSchema.nullable(),
});
export type WorktreeRevision = z.infer<typeof WorktreeRevisionSchema>;

async function git(cwd: string, ...args: string[]): Promise<string | null> {
  const outcome = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: isolatedGitEnvironment(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: LISTING_MAX_BYTES } },
    timeoutMs: QUERY_TIMEOUT_MS,
  });
  return outcome.exitCode === 0 ? commandText(outcome, 'stdout', { trim: false }) : null;
}

const records = (listing: string): string[] => listing.split('\0').filter(Boolean);

/** What Git would call the bytes of a file, so a changed file and its commit have one name. */
function blobId(bytes: Uint8Array): string {
  return new Bun.CryptoHasher('sha1')
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex');
}

/** `<mode> <blob>` of every file as it lies in the tree: the index, and the changed files read again. */
async function treeDigest(root: string): Promise<string | null> {
  const [indexed, changed] = await Promise.all([
    git(root, 'ls-files', '--stage', '-z'),
    git(root, 'ls-files', '--modified', '--others', '--exclude-standard', '-z'),
  ]);
  if (indexed === null || changed === null) return null;
  const files = new Map<string, string>();
  for (const record of records(indexed)) {
    /* `<mode> <blob> <stage>`, a tab and the name, which may hold a tab itself. */
    const tab = record.indexOf('\t');
    const [mode = '', blob = ''] = record.slice(0, tab).split(' ');
    files.set(record.slice(tab + 1), `${mode} ${blob}`);
  }
  let read = 0;
  for (const file of new Set(records(changed))) {
    const absolute = path.join(root, file);
    const stats = await orNullWhenAbsent(() => lstat(absolute));
    if (stats === null) files.delete(file);
    else if (stats.isSymbolicLink())
      files.set(file, `120000 ${blobId(Buffer.from(await readlink(absolute)))}`);
    else if (stats.isFile()) {
      read += stats.size;
      if (read > CHANGED_MAX_BYTES) return null;
      const mode = (stats.mode & 0o111) === 0 ? '100644' : '100755';
      files.set(file, `${mode} ${blobId(await readFile(absolute))}`);
    }
  }
  return sha256Hex(
    [...files]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([file, entry]) => `${entry} ${file}\0`)
      .join(''),
  );
}

/**
 * The state of the code a directory holds: the commit, and the files with what is not committed yet.
 * `null` outside a Git working tree and where Git does not answer. Nothing is written into the
 * repository: no object, and no lock of its index.
 */
export async function readWorktreeRevision(
  cwd: string,
): Promise<WorktreeRevision | null> {
  try {
    const root = (await git(cwd, 'rev-parse', '--show-toplevel'))?.trim();
    if (!root) return null;
    const [commit, tree] = await Promise.all([
      git(root, 'rev-parse', '--verify', '--quiet', 'HEAD'),
      treeDigest(root),
    ]);
    return { commit: GitShaSchema.nullable().parse(commit?.trim() || null), tree };
  } catch {
    // tolerates: no Git here, or a file replaced while it was read; the state is said as not known.
    return null;
  }
}
