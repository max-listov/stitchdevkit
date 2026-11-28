import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * The scripts a transport runs on a node over ssh need the same three things the launcher
 * needs: a checksum, an exclusive lock on an open descriptor, and the path a link resolves
 * to. A node is a Linux host with GNU coreutils and util-linux or a Mac without them, and
 * the launcher already carries the one implementation that works on both, between two
 * markers. Each script is prefixed with that block, read from the launcher shipped beside
 * this module, so there is one copy to fix and the node runs what the launcher runs.
 */

const LAUNCHER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'artifact',
  'release-launcher.sh',
);
const BEGIN = '# --- portable userland (begin)';
const END = '# --- portable userland (end)';

let block: string | undefined;

/** The launcher's portable userland block: `devkit_sha256*`, `devkit_lock_descriptor`, `devkit_resolve_path`, `devkit_home_directory`. */
export function portableUserlandBlock(): string {
  if (block !== undefined) return block;
  const launcher = readFileSync(LAUNCHER, 'utf8');
  const start = launcher.indexOf(BEGIN);
  const end = launcher.indexOf(END);
  if (start < 0 || end < start)
    throw new Error(
      'portable-userland-unmarked: the launcher no longer marks its portable userland block',
    );
  block = launcher.slice(start, end + END.length);
  return block;
}

/** A node script that may call the portable functions, whatever userland the node has. */
export function portableNodeScript(script: string): string {
  return `${portableUserlandBlock()}\n${script}`;
}

/** What the node runs to report a release's control status: verify the staged runner, then ask it. */
export function controlStatusNodeScript(remoteRoot: string): string {
  return portableNodeScript(
    `cd ${remoteRoot} && devkit_sha256_check_quiet checksums.sha256 && bun release-runner.js control-status`,
  );
}
