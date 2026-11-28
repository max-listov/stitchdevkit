import path from 'node:path';
import { readDirentsOrNull } from '../../src/fs-presence.ts';

/** Markdown a check reads, and Markdown it refuses to read through a link or a special file. */
export interface MarkdownEntries {
  readonly files: string[];
  /** `.md` names that are not regular files (a symlink, a FIFO): named, never followed or skipped. */
  readonly unreadable: string[];
}

/** One directory's regular Markdown files, refused `.md` entries and child directories. */
export async function markdownDirectory(
  directory: string,
): Promise<(MarkdownEntries & { directories: string[] }) | null> {
  const entries = await readDirentsOrNull(directory);
  if (entries === null) return null;
  const files: string[] = [];
  const unreadable: string[] = [];
  const directories: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) directories.push(full);
    else if (entry.name.endsWith('.md')) (entry.isFile() ? files : unreadable).push(full);
  }
  return {
    files: files.sort(),
    unreadable: unreadable.sort(),
    directories: directories.sort(),
  };
}

/** The full declared scope uses the same regular-file denominator as direct task readers. */
export async function markdownTree(directory: string): Promise<MarkdownEntries> {
  const found: MarkdownEntries = { files: [], unreadable: [] };
  const visit = async (current: string) => {
    const entries = await markdownDirectory(current);
    if (entries === null) return;
    found.files.push(...entries.files);
    found.unreadable.push(...entries.unreadable);
    for (const child of entries.directories) await visit(child);
  };
  await visit(directory);
  return found;
}
