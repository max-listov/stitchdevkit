import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/** A declaration can name only regular repository files, never a symlink escape. */
export async function readDeclaredRepositoryFile(
  root: string,
  file: string,
): Promise<Buffer> {
  RepositoryRelativePathSchema.parse(file);
  let absolute = path.resolve(root);
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    absolute = path.join(absolute, part);
    const entry = await lstat(absolute);
    if (
      entry.isSymbolicLink() ||
      (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory())
    )
      throw new Error(`declared-file-not-regular: ${file}`);
  }
  return readFile(absolute);
}
