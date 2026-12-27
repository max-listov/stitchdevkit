import { randomUUID } from 'node:crypto';
import { rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';

/** Points `destination` at `target` by one rename, so a reader never sees the link missing. */
export async function atomicSymlink(target: string, destination: string): Promise<void> {
  await mkdirExactMode(path.dirname(destination), { mode: 0o755, recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await symlink(target, temporary);
  await rename(temporary, destination);
}

/** Writes a document the whole node reads: world-readable, atomic, and durable in its directory. */
export async function writeInstalledJson(target: string, value: unknown): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o644,
    durability: 'directory',
  });
}
