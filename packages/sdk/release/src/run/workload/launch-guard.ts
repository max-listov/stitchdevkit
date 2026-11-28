import { stat } from 'node:fs/promises';
import path from 'node:path';
import { NODE_WORKLOAD_GUARD_COMMAND } from '../../node/commands/multicall-commands.ts';
import { RunWorkloadError } from './errors.ts';

/** What the resolution reads from the machine; a test supplies the identities. */
export interface InstalledGuardProbe {
  /** The launcher runs from the compiled multicall binary, not from source. */
  compiled: boolean;
  execPath: string;
  guardName: string;
  stat(file: string): Promise<{ dev: number | bigint; ino: number | bigint }>;
}

/**
 * The guard command of an installed launcher, or `undefined` when it runs from source.
 *
 * An installed launcher is one multicall binary and the guard is a link beside it, so the guard
 * is the binary itself under another name: the same device and inode. Anything else beside the
 * binary under that name is not this suite's guard and is refused. A missing guard is the
 * `stat` failure as it came; it is never replaced by a guess.
 */
export async function resolveInstalledGuard(
  probe: InstalledGuardProbe,
): Promise<readonly [string] | undefined> {
  if (!probe.compiled) return undefined;
  const guard = path.join(path.dirname(probe.execPath), probe.guardName);
  const [binary, leaf] = await Promise.all([
    probe.stat(probe.execPath),
    probe.stat(guard),
  ]);
  if (binary.dev !== leaf.dev || binary.ino !== leaf.ino)
    throw new RunWorkloadError('run-workload-guard-identity-mismatch');
  return [guard];
}

/** The guard of this process: compiled when its bundle lives in Bun's embedded filesystem. */
export function currentInstalledGuard(): Promise<readonly [string] | undefined> {
  return resolveInstalledGuard({
    compiled: import.meta.dir.includes('$bunfs'),
    execPath: process.execPath,
    guardName: NODE_WORKLOAD_GUARD_COMMAND,
    stat,
  });
}
