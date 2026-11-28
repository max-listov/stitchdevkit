import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../../test/fixtures/run-process.ts';

export async function git(root: string, ...args: string[]): Promise<string> {
  return requireProcessSync(['git', ...args], root);
}

export async function indexBytes(root: string): Promise<Uint8Array> {
  const gitPath = await git(root, 'rev-parse', '--git-path', 'index');
  return readFile(path.resolve(root, gitPath));
}
