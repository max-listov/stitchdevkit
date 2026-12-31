import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, readlink, stat } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import type { LeftOut, Unread } from './contract.ts';
import {
  bundleOwnCommits,
  type RepositoryFacts,
  repositoryFacts,
  workingChanges,
} from './git.ts';
import { isSecretFolder, secretByName } from './secrets.ts';

/** What tools make again. It is not in the copy of a folder without Git, where nothing else tells it from work. */
const MADE_AGAIN = new Set([
  '.git',
  'node_modules',
  '.build',
  'dist',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.parcel-cache',
  '.cache',
  '.esphome',
  '.pio',
  'DerivedData',
]);

export type FoundFile =
  | { kind: 'file'; path: string; from: string; mode: number; bytes: number }
  | { kind: 'link'; path: string; target: string };

export interface FoundFolder {
  readonly name: string;
  readonly repository:
    | (RepositoryFacts & {
        readonly deleted: readonly string[];
        /** The bundle of the commits no remote has. */
        readonly bundle: string | null;
      })
    | null;
  readonly files: readonly FoundFile[];
}

export interface FoundWork {
  readonly folders: readonly FoundFolder[];
  readonly leftOut: readonly LeftOut[];
  readonly unread: readonly Unread[];
}

const reason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Everything under `root` that would be lost with this machine: what Git repositories have changed and not
 * published, and whole folders that no remote knows. Nothing is written into any of them.
 */
export async function findWork(input: {
  root: string;
  leaveOut: Readonly<Record<string, string>>;
  /** How much of one folder is taken. */
  folderBytes: number;
  /** An empty folder for the bundles. */
  scratch: string;
}): Promise<FoundWork> {
  const { root, leaveOut, folderBytes, scratch } = input;
  const folders: FoundFolder[] = [];
  const leftOut: LeftOut[] = [];
  const unread: Unread[] = [];
  const seen = new Set<string>();
  /* Repositories and folders met inside another one; each is a folder of the copy of its own. */
  const waiting: string[] = [];

  const nameOf = (directory: string): string => path.relative(root, directory) || '.';
  const under = (name: string, relative: string): string =>
    name === '.' ? relative : `${name}/${relative}`;

  async function take(
    files: FoundFile[],
    name: string,
    relative: string,
    from: string,
  ): Promise<void> {
    const secret = secretByName(relative);
    if (secret !== null) {
      leftOut.push({ path: under(name, relative), why: 'secret', detail: secret });
      return;
    }
    try {
      const found: Stats | null = await lstatOrNull(from);
      if (found === null) {
        /* A file removed since it was listed is no loss; a name that is not UTF-8 is one that never opens. */
        if (relative.includes('\uFFFD'))
          unread.push({ path: under(name, relative), why: 'its name is not UTF-8' });
        return;
      }
      if (found.isDirectory()) waiting.push(from);
      else if (found.isSymbolicLink())
        files.push({ kind: 'link', path: relative, target: await readlink(from) });
      else if (found.isFile())
        files.push({
          kind: 'file',
          path: relative,
          from,
          mode: found.mode & 0o777,
          bytes: found.size,
        });
      else
        leftOut.push({
          path: under(name, relative),
          why: 'special-file',
          detail: 'a socket, a pipe or a device',
        });
    } catch (error) {
      unread.push({ path: under(name, relative), why: reason(error) });
    }
  }

  /** Every file of a folder; a repository inside it waits for its own turn. */
  async function walk(
    directory: string,
    name: string,
    deep: boolean,
  ): Promise<FoundFile[]> {
    const files: FoundFile[] = [];
    const visit = async (at: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(at, { withFileTypes: true });
      } catch (error) {
        unread.push({ path: nameOf(at), why: reason(error) });
        return;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const from = path.join(at, entry.name);
        const relative = path.relative(directory, from);
        if (entry.name === '.DS_Store') continue;
        if (!entry.isDirectory()) {
          await take(files, name, relative, from);
          continue;
        }
        if (MADE_AGAIN.has(entry.name)) continue;
        if (isSecretFolder(entry.name))
          leftOut.push({
            path: `${under(name, relative)}/`,
            why: 'secret',
            detail: 'a folder of keys',
          });
        else if (!deep || (await lstatOrNull(path.join(from, '.git'))) !== null)
          waiting.push(from);
        else await visit(from);
      }
    };
    await visit(directory);
    return files;
  }

  /** What is over the limit goes largest first, so that the most files stay. */
  function fit(name: string, files: FoundFile[]): FoundFile[] {
    const sizeOf = (file: FoundFile): number => (file.kind === 'file' ? file.bytes : 0);
    let total = files.reduce((sum, file) => sum + sizeOf(file), 0);
    const dropped = new Set<FoundFile>();
    for (const file of files.toSorted((a, b) => sizeOf(b) - sizeOf(a))) {
      if (total <= folderBytes) break;
      total -= sizeOf(file);
      dropped.add(file);
      leftOut.push({
        path: under(name, file.path),
        why: 'too-large',
        detail: `${sizeOf(file)} bytes; its folder is over the ${folderBytes} bytes taken of one`,
      });
    }
    return files.filter((file) => !dropped.has(file));
  }

  async function repository(directory: string, name: string): Promise<void> {
    const facts = await repositoryFacts(directory);
    const changes = await workingChanges(directory);
    let files: FoundFile[] = [];
    if (facts.remote === null) files = await walk(directory, name, true);
    else {
      for (const relative of changes.present)
        await take(files, name, relative, path.join(directory, relative));
      for (const relative of changes.repositories)
        waiting.push(path.join(directory, relative));
    }
    let bundle: string | null = path.join(scratch, `${folders.length}.bundle`);
    if (!(await bundleOwnCommits(directory, facts, bundle))) bundle = null;
    else {
      const { size } = await stat(bundle);
      if (size > folderBytes) {
        leftOut.push({
          path: name,
          why: 'too-large',
          detail: `its unpublished commits are ${size} bytes, over the ${folderBytes} bytes taken of one folder`,
        });
        bundle = null;
      }
    }
    files = fit(name, files);
    if (files.length > 0 || changes.deleted.length > 0 || bundle !== null)
      folders.push({
        name,
        repository: { ...facts, deleted: changes.deleted, bundle },
        files,
      });
  }

  async function look(directory: string): Promise<void> {
    const name = nameOf(directory);
    if (seen.has(directory)) return;
    seen.add(directory);
    const why = leaveOut[name];
    if (why !== undefined) {
      leftOut.push({ path: name, why: 'by-setting', detail: why });
      return;
    }
    try {
      if ((await lstatOrNull(path.join(directory, '.git'))) !== null) {
        await repository(directory, name);
        return;
      }
      const files = fit(name, await walk(directory, name, directory !== root));
      if (files.length > 0) folders.push({ name, repository: null, files });
    } catch (error) {
      unread.push({ path: name, why: reason(error) });
    }
  }

  await lstat(root);
  waiting.push(root);
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift())
    await look(next);
  folders.sort((a, b) => (a.name < b.name ? -1 : 1));
  return { folders, leftOut, unread };
}
