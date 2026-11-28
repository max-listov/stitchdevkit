import { chmod, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';

/*
 * A node is a Linux host with GNU coreutils and util-linux, or a Mac without them: no sha256sum,
 * no flock, no getent, no systemd-run, and shasum and perl in their place. A test that runs a
 * shipped shell script on a PATH holding only what such a host has makes the fallbacks the code
 * that executes, not code that is read and believed.
 */

const tempRoot = temporaryRoots();

/** What a host without the GNU tools has and the node scripts need; absent names are the point. */
export const MAC_LIKE_TOOLS = [
  'awk',
  'basename',
  'bash',
  'cat',
  'chmod',
  'cmp',
  'cp',
  'cut',
  'dirname',
  'env',
  'git',
  'grep',
  'id',
  'install',
  'mkdir',
  'mv',
  'nice',
  'nohup',
  'perl',
  'readlink',
  'rm',
  'sed',
  'shasum',
  'sleep',
  'tr',
];

/** The tools the host lacks, which a test must be able to show are not reachable. */
export const GNU_ONLY_TOOLS = ['sha256sum', 'flock', 'getent', 'systemd-run'];

/**
 * A directory to use as the whole PATH of a host without the GNU tools, with `bun` in it.
 * `readlink: 'without -f'` stands in for an older macOS readlink, which refuses `-f`.
 */
export async function macLikeBin(
  options: { readlink?: 'without -f' } = {},
): Promise<string> {
  const bin = await tempRoot('devkit-mac-like-bin-');
  for (const name of MAC_LIKE_TOOLS) {
    if (name === 'readlink' && options.readlink === 'without -f') continue;
    const real = Bun.which(name);
    if (!real)
      throw new Error(`the test host has no ${name} to stand in for the other userland`);
    await symlink(real, path.join(bin, name));
  }
  if (options.readlink === 'without -f') {
    const real = Bun.which('readlink');
    if (!real) throw new Error('the test host has no readlink');
    await writeFile(
      path.join(bin, 'readlink'),
      `#!${Bun.which('bash')}\nfor argument in "$@"; do case "$argument" in -f|-e|-m) echo "readlink: illegal option -- \${argument#-}" >&2; exit 1 ;; esac; done\nexec ${real} "$@"\n`,
    );
    await chmod(path.join(bin, 'readlink'), 0o755);
  }
  await symlink(process.execPath, path.join(bin, 'bun'));
  return bin;
}

/** The environment of a process on that host: its PATH is the bin and nothing else. */
export function environmentOn(
  bin: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { PATH: bin, HOME: bin, ...extra };
}
