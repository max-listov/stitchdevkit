import { chmod, chown, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mkdirExactMode } from './exact-mode-directory.ts';

/**
 * Whose runs live in a root: the account the root is named after, when that is not the
 * process taking it. Only a privileged process can name another account.
 */
export interface RunScratchAccount {
  uid: number;
  gid: number;
}

function currentUid(): number | null {
  return process.getuid?.() ?? null;
}

/**
 * The one directory all of an account's run scratch lives in, `<tmp>/stitchdevkit-<uid>`.
 *
 * Run scratch used to be a scatter of `<prefix>-XXXXXX` directories straight in the shared
 * temporary directory: every prefix a place of its own, nothing to point a retention rule or a
 * footprint reading at, and nothing between one user's runs and the next user's. Named by uid,
 * so that two accounts on one machine never share a root and a sweep never has to ask whose
 * a directory is.
 */
export function runScratchRoot(
  temporary: string = os.tmpdir(),
  uid: number | null = currentUid(),
  prefix = 'stitchdevkit',
): string {
  return path.join(temporary, `${prefix}-${uid ?? 'user'}`);
}

/**
 * Take the root: create it `0700` when it is not there, and refuse one that is not the
 * account's own.
 *
 * The shared temporary directory is sticky and world-writable, so any user can plant a name
 * in it first. A root that is a link, belongs to another uid, or is not a directory is not
 * ours and a run does not go inside it; one that is ours with a looser mode is tightened,
 * because the mode is the whole boundary between this account's runs and everyone else.
 */
export async function takeRunScratchRoot(input: {
  temporary?: string;
  owner?: RunScratchAccount;
  prefix?: string;
}): Promise<string> {
  const uid = input.owner?.uid ?? currentUid();
  const root = runScratchRoot(input.temporary, uid, input.prefix);
  const created = await mkdirExactMode(root, { mode: 0o700, recursive: true });
  if (created !== undefined && input.owner !== undefined)
    await chown(root, input.owner.uid, input.owner.gid);
  const found = await lstat(root);
  if (found.isSymbolicLink() || !found.isDirectory())
    throw new Error(`run-scratch-root-not-a-directory: ${root} is not a plain directory`);
  if (uid !== null && found.uid !== uid)
    throw new Error(
      `run-scratch-root-foreign: ${root} belongs to uid ${found.uid}, not ${uid}`,
    );
  if ((found.mode & 0o077) !== 0) await chmod(root, 0o700);
  return root;
}
