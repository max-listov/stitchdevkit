import path from 'node:path';
import {
  createManagedFileBoundary,
  ManagedFileError,
  writeFileAtomic,
} from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type InitialPm2Checkpoint,
  InitialPm2CheckpointSchema,
} from './pm2-initial-contract.ts';
export function checkpointPath(context: Pick<ReleaseProcessContext, 'stateRoot'>) {
  return path.join(context.stateRoot, 'initial-adoption', 'checkpoint.json');
}
export async function checkpoint(context: Pick<ReleaseProcessContext, 'stateRoot'>) {
  try {
    const file = checkpointPath(context);
    const boundary = await createManagedFileBoundary({
      root: path.dirname(file),
      maxReadBytes: 1024 * 1024,
    });
    const source = await boundary.read(path.basename(file), {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
    });
    return InitialPm2CheckpointSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source.bytes)),
    );
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND') return null;
    throw error;
  }
}
export async function persist(
  context: Pick<ReleaseProcessContext, 'stateRoot'>,
  value: InitialPm2Checkpoint,
  exclusive: boolean,
) {
  const file = checkpointPath(context);
  await mkdirExactMode(path.dirname(file), { mode: 0o700, recursive: true });
  const bytes = `${JSON.stringify(InitialPm2CheckpointSchema.parse(value))}\n`;
  await writeFileAtomic(file, bytes, {
    mode: 0o600,
    replace: !exclusive,
    durability: 'directory',
  });
}
