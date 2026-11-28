import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { syncDirectory } from './sync-directory.ts';

/** A durable record is readable by its owner and its operator group. */
export const DURABLE_FILE_MODE = 0o640;

/** Re-establish a retained publication's file and parent-directory barriers. */
async function syncRetainedFile(target: string): Promise<void> {
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error('Retained record is not regular');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(path.dirname(target));
}

/** Fault injection belongs at the owning primitive, never at copied syscalls. */
export function createDurableFileStore(primitive = writeFileAtomic) {
  const write = (content: string, target: string, replace: boolean) =>
    primitive(target, content, {
      replace,
      mode: DURABLE_FILE_MODE,
      durability: 'directory',
    });
  return {
    /** Provisioned parent required; existing bytes are never replaced. */
    create: (content: string, target: string) => write(content, target, false),
    async replace(content: string, target: string): Promise<void> {
      await mkdir(path.dirname(target), { recursive: true });
      await write(content, target, true);
    },
    sync: syncRetainedFile,
  };
}

export const durableFiles = createDurableFileStore();
