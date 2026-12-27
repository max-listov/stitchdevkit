import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import {
  gateInputDigest,
  trackedFiles,
} from '../packages/sdk/src/accountability/digests.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { withGateUmask } from './gate-umask.ts';

/**
 * The tree a gate run proves, taken once at its start.
 *
 * The stages used to run in the working checkout, so an edit made while they ran landed under
 * them: some tests read the old bytes and some the new, and the run could only end by refusing
 * (`Prepared SDK source changed during the run`). A run now proves a copy of the checkout as it
 * was when it began, and the working tree stays free for the person editing it.
 *
 * The copy is what a gate already counts as its input — every tracked and untracked file that is
 * not ignored, the gate input digest's own list (`trackedFiles`) — with modes and links as they
 * are. Git is a shared clone with the checkout's own index copied in: HEAD, tags and every blob
 * are the checkout's (staged ones included), so a test that reads the tracked set or the staged
 * state reads what it reads in the checkout. Dependencies are installed into the copy from the
 * frozen lockfile (the gate's own scripts import the package, and the workspace link must name the
 * copy's package), and the install is proved to change no tracked file against the untouched copy:
 * a bin committed without its executable bit is chmod-ed by the install, and a check made after
 * it could never see that. A clean file is judged by Git's own status; a file that already differs
 * from the index is compared by its bytes' sha256, and a link by its target, because for those
 * the status and the size read the same after an install that rewrote them. Measured on a
 * development node: the copy 0.6 s, the install 0.5 s, the whole snapshot of this repository
 * 1.9 s with or without the hashing.
 *
 * The install copies its files out of Bun's cache instead of linking them (`--backend=copyfile`,
 * 0.7 s against 0.2 s for this repository's lockfile). A hard link is the cache's own inode: Bun
 * sets a declared bin's mode from the umask of whichever install runs last, so an install in
 * another project under a private umask turned the snapshot's `next` bin into `0700` while a run
 * read it, and a role running without root could no longer start; and handing the scratch to the
 * gate account (`chown -R`) gave every cached file to that account.
 */
interface GateSnapshot {
  root: string;
  fingerprint: string;
}

async function git(cwd: string, args: string[], maxBytes = 64 * 1024 * 1024) {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes } },
    timeoutMs: 120_000,
  });
  requireExitZero(result, `git ${args.join(' ')}`);
  return commandText(result, 'stdout', { trim: false });
}

/**
 * What "the same tree" means for a gate verdict: the bytes the gates read (the gate input
 * digest), the index (mode and blob of every staged path) and which files are executable. A
 * byte digest alone called a tree unchanged after a declared bin lost its executable bit or a
 * different blob was staged.
 */
async function gateTreeFingerprint(root: string): Promise<string> {
  const hash = createHash('sha256');
  hash.update(await gateInputDigest({ root, excludedPaths: [], excludedPatterns: [] }));
  hash.update('\0index\0');
  hash.update(await git(root, ['ls-files', '--stage', '-z']));
  hash.update('\0executable\0');
  for (const file of await trackedFiles(root)) {
    const found = await lstat(path.join(root, file));
    if (found.isFile() && found.mode & 0o111) hash.update(`${file}\0`);
  }
  return hash.digest('hex');
}

export async function takeGateSnapshot(input: {
  checkout: string;
  target: string;
}): Promise<GateSnapshot> {
  const checkout = path.resolve(input.checkout);
  const target = path.resolve(input.target);
  return await withGateUmask(async () => {
    await git(path.dirname(target), [
      'clone',
      '--shared',
      '--no-checkout',
      '--quiet',
      checkout,
      target,
    ]);
    const gitDirectory = (
      await git(checkout, ['rev-parse', '--absolute-git-dir'])
    ).trim();
    const targetIndex = path.join(target, '.git/index');
    await copyFile(path.join(gitDirectory, 'index'), targetIndex);
    await chmod(targetIndex, 0o644);
    for (const file of await trackedFiles(checkout)) {
      const from = path.join(checkout, file);
      const to = path.join(target, file);
      /*
       * The checkout may be edited while this runs: a file listed and then removed (the temporary
       * half of a rename-into-place edit) is simply not part of the copy, whose own fingerprint
       * then says exactly what was proved.
       */
      const found = await lstat(from).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (!found) continue;
      await mkdir(path.dirname(to), { recursive: true });
      if (found.isSymbolicLink()) await cp(from, to, { verbatimSymlinks: true });
      else {
        let copied = true;
        await copyFile(from, to).catch((error: unknown) => {
          if (isMissing(error)) {
            copied = false;
            return;
          }
          throw error;
        });
        if (copied) await chmod(to, found.mode & 0o111 ? 0o755 : 0o644);
      }
    }
    const untouched = await trackedState(target);
    const install = await runFiniteCommand({
      argv: [process.execPath, 'install', '--frozen-lockfile', '--backend=copyfile'],
      cwd: target,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4 * 1024 * 1024 } },
      timeoutMs: 300_000,
    });
    requireExitZero(install, 'bun install in the gate snapshot');
    const installed = await trackedState(target);
    const changed = [...installed].filter(
      ([file, state]) => untouched.get(file) !== state,
    );
    if (changed.length > 0)
      throw new Error(
        `gate-snapshot-install-changed-tracked: the install changed ${changed.map(([file]) => file).join(', ')}; commit what it writes (a bin's mode, a lockfile) so an install leaves the tree as it is`,
      );
    await makeInstallReadable(target);
    return { root: target, fingerprint: await gateTreeFingerprint(target) };
  });
}

/**
 * The install is read by more than the account that made it: the native lane binds the snapshot's
 * `node_modules` into units that run as an account without root. `bun install --backend=copyfile`
 * copies each file with the mode it has in Bun's package cache, not under the gate's umask, and a
 * cache first filled from a shell with umask `077` holds files at 600 and directories at 700. The
 * unit then could not read `@swc/helpers` beside Next.js and failed with `Cannot find module`, on a
 * tree another machine's gate passed. `a+rX` adds read for everyone, and execute only where some
 * execute already is, so no tracked file changes what Git records of it.
 */
export async function makeInstallReadable(target: string): Promise<void> {
  const readable = await runFiniteCommand({
    argv: ['chmod', '-R', 'a+rX', target],
    cwd: target,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: 120_000,
  });
  requireExitZero(readable, 'make the gate snapshot install readable');
}

/** What Git tracks of a file besides its bytes — whether it is executable — with its size for the bytes. */
function describeAsGitDoes(found: { mode: number; size: number }): string {
  return `${found.mode & 0o111 ? 'x' : '-'}:${found.size}`;
}

/**
 * A file that already differs from the index, as it is: its content, or a link's target.
 *
 * Git's status of such a file reads ` M` before the install and ` M` after it, and its size
 * is whatever it was, so an install that rewrote it to other bytes of the same length, or
 * pointed a modified link somewhere else of the same length, changed nothing the status or
 * the size could show. A clean file needs none of this: Git itself says it changed.
 */
async function describeAsItIs(root: string, file: string, found: Stats): Promise<string> {
  if (found.isSymbolicLink()) return `link->${await readlink(path.join(root, file))}`;
  if (!found.isFile()) return describeAsGitDoes(found);
  const bytes = await readFile(path.join(root, file));
  return `${describeAsGitDoes(found)}:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Each tracked file's state as Git sees it in the working tree, and as it is where it differs. */
async function trackedState(root: string): Promise<Map<string, string>> {
  const status = await git(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=no',
  ]);
  const state = new Map<string, string>();
  for (const entry of status.split('\0').filter(Boolean)) {
    const file = entry.slice(3);
    // tolerates: a path Git reports deleted; it is recorded as absent.
    const found = await lstat(path.join(root, file)).catch(() => null);
    state.set(
      file,
      `${entry.slice(0, 2)}:${found ? await describeAsItIs(root, file, found) : 'absent'}`,
    );
  }
  for (const file of await trackedFiles(root)) {
    if (state.has(file)) continue;
    // tolerates: a listed file gone since the listing; it has no state to compare.
    const found = await lstat(path.join(root, file)).catch(() => null);
    if (found?.isFile()) state.set(file, `clean:${describeAsGitDoes(found)}`);
  }
  return state;
}

/** Whether the checkout still is the tree the run proved, said in one line in every case. */
export async function describeSnapshotAgreement(
  checkout: string,
  snapshot: GateSnapshot,
): Promise<string> {
  const proved = snapshot.fingerprint.slice(0, 12);
  let now: string;
  try {
    now = await gateTreeFingerprint(path.resolve(checkout));
  } catch (error) {
    return `→ this run proved snapshot ${proved}; the working tree could not be compared with it (${error instanceof Error ? error.message : String(error)}); run the gates again before releasing it`;
  }
  return now === snapshot.fingerprint
    ? `→ the working tree is the snapshot this run proved (${proved})`
    : `→ the working tree changed while the gates ran: this run proved snapshot ${proved}, the tree is now ${now.slice(0, 12)}; run the gates again before releasing it`;
}
