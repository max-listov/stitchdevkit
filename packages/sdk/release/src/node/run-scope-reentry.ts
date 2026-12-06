import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveRunCliPrefix(): [string, ...string[]] {
  if (import.meta.dir.includes('$bunfs')) {
    const kernelArgv =
      process.platform === 'linux'
        ? readFileSync('/proc/self/cmdline').toString('utf8').split('\0').filter(Boolean)
        : null;
    const binary = kernelArgv?.[0] || process.argv0 || process.execPath;
    if (path.basename(binary) === 'devkit') return [binary, 'run'];
    return [binary];
  }
  const currentFile = fileURLToPath(import.meta.url);
  const extension = currentFile.endsWith('.ts') ? '.ts' : '.js';
  return [
    process.execPath,
    '--no-env-file',
    path.join(path.dirname(currentFile), `run-place-cli${extension}`),
  ];
}

/**
 * Build argv that re-enters `devkit-run` / `devkit run` once inside a granted scope wrapper so
 * parallel wave steps or test shards share one systemd scope unit without unit-name collisions.
 */
export function buildScopeReentryArgv(
  wrapper: readonly string[],
  reentryArgs: readonly string[],
): [string, ...string[]] {
  const [head, ...rest] = [...wrapper, ...resolveRunCliPrefix(), ...reentryArgs];
  if (head === undefined) throw new Error('run-scope-reentry-empty-command');
  return [head, ...rest];
}
