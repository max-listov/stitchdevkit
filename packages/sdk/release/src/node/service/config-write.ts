import { randomUUID } from 'node:crypto';
import { chown, lstat, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { writeFileExactMode } from '../../../../src/exact-mode-file.ts';
import { ignoreMissing } from '../../../../src/fs-presence.ts';

type ConfigAttributes = { mode: number; uid: number; gid: number };

async function assertRevision(input: {
  file: string;
  target: string;
  bytes: string;
  attributes: ConfigAttributes;
}): Promise<void> {
  const actualTarget = await realpath(input.file);
  const attributes = await lstat(input.target);
  if (
    actualTarget !== input.target ||
    !attributes.isFile() ||
    (attributes.mode & 0o777) !== input.attributes.mode ||
    attributes.uid !== input.attributes.uid ||
    attributes.gid !== input.attributes.gid ||
    (await readFile(input.target, 'utf8')) !== input.bytes
  )
    throw new Error(`wire-node-configuration-changed: ${input.file}`);
}

async function replaceRevision(input: {
  file: string;
  target: string;
  previous: string;
  next: string;
  attributes: ConfigAttributes;
}): Promise<void> {
  const temporary = `${input.target}.${randomUUID()}.stitchdevkit.tmp`;
  try {
    await assertRevision({ ...input, bytes: input.previous });
    await writeFileExactMode(temporary, input.next, { mode: input.attributes.mode });
    if (
      input.attributes.uid !== process.getuid?.() ||
      input.attributes.gid !== process.getgid?.()
    )
      await chown(temporary, input.attributes.uid, input.attributes.gid);
    await assertRevision({ ...input, bytes: input.previous });
    await rename(temporary, input.target);
  } finally {
    await unlink(temporary).catch(ignoreMissing('service registration temporary file'));
  }
}

/** Undo exactly our canonical config revision, retaining aliases and refusing foreign edits. */
export async function writeNodeServiceConfiguration(input: {
  file: string;
  target: string;
  previous: string;
  next: string;
  onRollback?: (action: () => Promise<void>) => void;
}): Promise<void> {
  const stat = await lstat(input.target);
  const attributes = { mode: stat.mode & 0o777, uid: stat.uid, gid: stat.gid };
  await replaceRevision({ ...input, attributes });
  input.onRollback?.(() =>
    replaceRevision({
      ...input,
      attributes,
      previous: input.next,
      next: input.previous,
    }),
  );
}
