import path from 'node:path';
import {
  createManagedFileBoundary,
  ManagedFileError,
  writeFileAtomic,
} from 'stitchkit/files';
import { observeProcessInstance } from 'stitchkit/process';
import {
  type LauncherEvidence,
  LauncherEvidenceSchema,
  LauncherPhaseSchema,
} from './launcher-evidence.ts';

/** Eight reopens, the last after 128 ms: a quarter of a second in all. */
const LAST_REOPEN = 8;

export async function readLauncherJson(file: string, maximum = 16_384): Promise<unknown> {
  const boundary = await createManagedFileBoundary({
    root: path.dirname(file),
    maxReadBytes: maximum,
  });
  const read = async () => {
    const source = await boundary.read(path.basename(file), {
      rejectSymlinks: true,
      observe: true,
      stable: true,
    });
    const observation = source.observation;
    if (!observation) throw new Error('launcher descriptor observation missing');
    // Apply link policy to the same descriptor snapshot before decoding any bytes.
    // Atomic replacement can retire it before its first stat, leaving nlink === 0.
    if (observation.nlink === 0)
      throw new ManagedFileError(
        'FILE_CHANGED',
        'launcher file was replaced during read',
      );
    if (observation.nlink !== 1)
      throw new ManagedFileError('FILE_UNSAFE_LINK', 'launcher file has multiple links');
    return source;
  };
  // Atomic publication can unlink the opened inode during a stable read.
  // Reopen a bounded number of times, later each time: on a loaded machine three opens in a row fell
  // on three replacements. Never decode a rejected snapshot or retry unsafe paths.
  const source = await (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (
          !(error instanceof ManagedFileError) ||
          error.code !== 'FILE_CHANGED' ||
          attempt === LAST_REOPEN
        )
          throw error;
        await Bun.sleep(2 ** attempt);
      }
    }
  })();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes));
}

export async function writeLauncherEvidence(
  root: string,
  input: LauncherEvidence,
): Promise<void> {
  const evidence = LauncherEvidenceSchema.parse(input);
  await writeFileAtomic(
    path.join(root, 'evidence.json'),
    `${JSON.stringify(evidence)}\n`,
    { mode: 0o600, durability: 'directory' },
  );
}

export async function launcherProcessIdentity(pid: number): Promise<string | null> {
  const observed = await observeProcessInstance(pid);
  return observed.state === 'observed'
    ? `${observed.instance.bootId}:${observed.instance.startId}`
    : null;
}

export async function readLauncherPhase(
  root: string,
): Promise<LauncherEvidence['phase']> {
  try {
    return LauncherPhaseSchema.parse(
      await readLauncherJson(path.join(root, 'phase.json'), 128),
    );
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND')
      return 'starting';
    throw error;
  }
}
