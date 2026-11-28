import { chown, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcessSync } from './run-process.ts';
import { temporaryRoots } from './temp-root.ts';

const tempRoot = temporaryRoots();

/** The account a root run hands the probe to: the kernel's overflow user, which owns nothing. */
const UNPRIVILEGED = { uid: 65534, gid: 65534 };

/**
 * Runs `source` as a program of an account without root and returns the one JSON line it prints.
 *
 * Root reads and writes past every file mode, so a refusal that exists only for an account without
 * root cannot be produced inside a root process by any fixture. Without root the program runs as it
 * is. Under root it is bundled into one file (the repository need not be readable by that account),
 * placed in a directory that account owns, and run as it with that directory as its home and its
 * temporary directory. The program is the same in both lanes; only the account changes.
 */
export async function runUnprivileged(source: string): Promise<unknown> {
  const root = await tempRoot.under('/tmp', 'devkit-unprivileged-');
  const entry = path.join(root, 'probe.ts');
  await writeFile(entry, source);
  if (process.getuid?.() !== 0) {
    const printed = await requireProcess([process.execPath, entry], root, {
      environmentWith: { TMPDIR: root },
    });
    return JSON.parse(printed);
  }
  const home = path.join(root, 'home');
  const bundle = path.join(home, 'probe.js');
  await requireProcess(
    [process.execPath, 'build', entry, '--target', 'bun', '--outfile', bundle],
    root,
  );
  await chown(root, UNPRIVILEGED.uid, UNPRIVILEGED.gid);
  for (const owned of [home, bundle])
    await chown(owned, UNPRIVILEGED.uid, UNPRIVILEGED.gid);
  const run = runProcessSync([process.execPath, bundle], home, {
    ...UNPRIVILEGED,
    environment: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home },
  });
  if (run.exitCode !== 0)
    throw new Error(`the unprivileged probe failed (${run.exitCode}): ${run.stderr}`);
  return JSON.parse(run.stdout);
}
