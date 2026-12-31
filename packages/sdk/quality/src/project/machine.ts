import { readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { nodeTargetRoot, underNodeRoot } from '../../../src/node-target-root.ts';
import { projectReader } from './describe.ts';
import { createFileMemory, isDirectory, isThere } from './file-memory.ts';
import type { ProjectReader } from './reader.ts';
import type { MachineProject, MachineProjects, ProjectDescription } from './schema.ts';

/** Beside the zone mark: what a machine says about itself to every tool on it, one fact in a file. */
const PROJECTS_FOLDER_FILE = '/etc/stitch/projects';
const PROJECTS_FOLDER_MAX_BYTES = 4_096;
/** A folder of repositories, the folder of one project in it, and a folder of such folders above. */
const DEEPEST = 3;
/** A folder with more in it holds data and not repositories. */
const MOST_ENTRIES = 500;

/** Where the machine under the node root names the folder of its repositories. */
export function projectsFolderFile(targetRoot?: string): string {
  return underNodeRoot(nodeTargetRoot({ targetRoot }), PROJECTS_FOLDER_FILE);
}

/** What the search takes from the machine. Everything but `stat` is asked only of a changed folder. */
export interface MachineSource {
  /** The folders in a folder, links not among them; throws when it cannot be read. */
  readonly folders: (directory: string) => string[];
  readonly text: (file: string, maxBytes: number) => Promise<string>;
  readonly home: string;
  readonly platform: NodeJS.Platform;
}

export const thisMachine = (): MachineSource => ({
  folders: (directory) =>
    readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(),
  text: readBoundedRegularFile,
  home: homedir(),
  platform: process.platform,
});

const isInside = (directory: string, folder: string): boolean => {
  const from = path.relative(folder, directory);
  return from === '' || !(from === '..' || from.startsWith(`..${path.sep}`));
};

function realFolder(directory: string): string | null {
  if (!path.isAbsolute(directory) || !isDirectory(directory)) return null;
  try {
    return realpathSync(directory);
  } catch {
    // tolerates: a folder removed between the two questions; it is said as not there.
    return null;
  }
}

/** A `.git` that is a file is a second worktree, or a submodule, of a repository that stands elsewhere. */
const isRepository = (directory: string): boolean =>
  isDirectory(path.join(directory, '.git')) ||
  (!isThere(path.join(directory, '.git')) &&
    isDirectory(path.join(directory, 'docs/backlog')));

type Folder = Pick<Extract<MachineProjects, { status: 'found' }>, 'folder' | 'source'>;

const unknown = (
  reason: Extract<MachineProjects, { status: 'unknown' }>['reason'],
  detail: string,
): MachineProjects => ({ status: 'unknown', reason, detail });

/** The face of a project is the one its source shows, and the source stands for it. */
function asOne(
  key: string | null,
  dir: string,
  found: ProjectDescription,
): MachineProject {
  const standing =
    found.checkouts.find(({ role }) => role === 'source') ?? found.checkouts[0];
  const checkouts = found.checkouts.map((checkout) => ({ ...checkout, current: false }));
  return {
    ...found,
    dir: key === null ? dir : (standing?.dir ?? dir),
    repository: key === null ? found.repository : (standing?.repository ?? null),
    checkouts,
  };
}

export function createMachineReader(
  reader: ProjectReader,
  machine: MachineSource,
): (input: { near: readonly string[]; declaration: string }) => Promise<MachineProjects> {
  const listings = createFileMemory<string[]>();
  const declarations = createFileMemory<string>();

  /** The home folder, what is above it and the places of temporary files hold more than repositories. */
  const isTooWide = (folder: string): boolean =>
    [machine.home, tmpdir(), '/tmp'].some((place) => isInside(place, folder));

  /**
   * The folder most of the repositories lie in, going by some directories in them. Two checkouts of
   * one project share a folder of their own, and the repositories lie beside that one.
   */
  async function derived(near: readonly string[]): Promise<string | null> {
    const votes = new Map<string, number>();
    const repositories = new Set<string>();
    for (const directory of near) {
      let at = realFolder(directory);
      while (at !== null && !isThere(path.join(at, '.git')))
        at = path.dirname(at) === at ? null : path.dirname(at);
      if (at !== null) repositories.add(at);
    }
    for (const repository of repositories) {
      const beside = path.dirname(repository);
      const shared = (await reader.describe(beside)).project !== null;
      const folder = shared ? path.dirname(beside) : beside;
      if (!isTooWide(folder)) votes.set(folder, (votes.get(folder) ?? 0) + 1);
    }
    const [first] = [...votes].sort(
      ([left, a], [right, b]) => b - a || left.localeCompare(right),
    );
    return first?.[0] ?? null;
  }

  async function folderOf(
    near: readonly string[],
    declaration: string,
  ): Promise<Folder | MachineProjects> {
    if (!isThere(declaration)) {
      const folder = await derived(near);
      return folder === null
        ? unknown(
            'not-declared',
            `${declaration} is absent and no repository leads to a folder; name it with \`devkit projects folder <directory>\``,
          )
        : { folder, source: 'derived' };
    }
    const written = await declarations(declaration, () =>
      machine.text(declaration, PROJECTS_FOLDER_MAX_BYTES),
    );
    const named = written?.replace(/\n$/u, '') ?? '';
    if (!path.isAbsolute(named) || /[\0\n]/u.test(named))
      return unknown(
        'declaration-invalid',
        `${declaration} holds no absolute path; it is one line, the folder of the repositories`,
      );
    const folder = realFolder(named);
    if (folder === null)
      return unknown(
        'folder-unreadable',
        `${named}, named in ${declaration}, is no folder`,
      );
    /* macOS asks a person before a program may look into the Documents and Downloads of a home. */
    if (machine.platform === 'darwin' && isInside(machine.home, folder))
      return unknown(
        'folder-is-home',
        `${named}, named in ${declaration}, is the home folder or above it, and macOS would ask for access to Documents and Downloads; name the folder of the repositories in it`,
      );
    return { folder, source: 'declared' };
  }

  return async ({ near, declaration }) => {
    const found = await folderOf(near, declaration);
    if ('status' in found) return found;
    const unread: string[] = [];
    const repositories: string[] = [];
    const look = async (directory: string, depth: number): Promise<void> => {
      const names = await listings(directory, async () => machine.folders(directory));
      if (names === null || names.length > MOST_ENTRIES) {
        unread.push(directory);
        return;
      }
      for (const name of names) {
        if (name.startsWith('.') || name === 'node_modules') continue;
        const inner = path.join(directory, name);
        if (isRepository(inner)) repositories.push(inner);
        else if (depth < DEEPEST && !isThere(path.join(inner, '.git')))
          await look(inner, depth + 1);
      }
    };
    await look(found.folder, 1);
    if (unread.includes(found.folder))
      return unknown(
        'folder-unreadable',
        `${found.folder} cannot be read, or holds more than ${MOST_ENTRIES} folders`,
      );
    const projects = new Map<string, MachineProject>();
    const unclaimed: MachineProject[] = [];
    for (const directory of repositories) {
      const described = await reader.describe(directory);
      const { project } = described;
      const one = asOne(project, directory, described);
      if (project === null) {
        unclaimed.push(one);
        continue;
      }
      /* A project may have checkouts in two folders: they are one project, seen from each of them. */
      const known = projects.get(project);
      const others = one.checkouts.filter(
        ({ dir }) => known?.checkouts.every((checkout) => checkout.dir !== dir) ?? true,
      );
      if (known === undefined) projects.set(project, one);
      else if (others.length > 0)
        projects.set(project, { ...known, checkouts: [...known.checkouts, ...others] });
    }
    return {
      status: 'found',
      ...found,
      projects: [
        ...[...projects].sort(([a], [b]) => a.localeCompare(b)).map(([, one]) => one),
        ...unclaimed,
      ],
      unread,
    };
  };
}

let reader: ReturnType<typeof createMachineReader> | undefined;

/**
 * The folder this machine keeps its repositories in, and every project there, each once and in the form
 * `describeProject` gives it, its working half among its checkouts.
 *
 * The machine names the folder itself in `/etc/stitch/projects`. Without that it is the folder most of the
 * repositories of `near` lie in (directories the caller works in; its own by default), so two programs
 * agree for certain only on a machine that names it. The home folder is never taken for it. A second
 * worktree gives no second project; a folder with `docs/backlog` and no Git is listed as it is.
 *
 * A resident program may ask on every pass: a call that finds nothing changed asks only `stat`.
 */
export function describeMachineProjects(
  input: { near?: readonly string[] } = {},
): Promise<MachineProjects> {
  reader ??= createMachineReader(projectReader, thisMachine());
  return reader({
    near: input.near ?? [process.cwd()],
    declaration: projectsFolderFile(),
  });
}

/**
 * The checkouts of this machine by the repository they are of, `owner/repository`. Empty on a machine whose folder of
 * repositories nobody named and nothing leads to.
 */
export async function repositoriesOfMachine(
  near: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const machine = await describeMachineProjects({ near });
  const checkouts = new Map<string, string[]>();
  if (machine.status === 'unknown') return checkouts;
  for (const { dir, repository } of machine.projects.flatMap((one) => one.checkouts))
    if (repository !== null)
      checkouts.set(repository, [...(checkouts.get(repository) ?? []), dir]);
  return checkouts;
}
