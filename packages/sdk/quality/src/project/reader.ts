import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { gitQuery } from '../git-query.ts';
import {
  ProjectPresentationAssetError,
  readProjectPresentationAsset,
} from '../passport-presentation.ts';
import { type ProjectDeclaration, parseProjectDeclaration } from './declaration.ts';
import { createFileMemory, isDirectory, isThere } from './file-memory.ts';
import { namesRepository, originPath, repositoryKey } from './origin.ts';
import type {
  ProjectCheckout,
  ProjectDescription,
  ProjectFace,
  ProjectPicture,
} from './schema.ts';

const PASSPORT = '.passport.json';
const PASSPORT_MAX_BYTES = 1_048_576;
/** A `gitdir:` line or a relative path. */
const GIT_POINTER_MAX_BYTES = 65_536;
const GIT_ORIGIN_MAX_BYTES = 65_536;

/** A picture with the bytes its digest names. */
export type ProjectPictureContent = ProjectPicture & { readonly content: Uint8Array };

/** Everything the reader takes from the machine besides `stat`: each call here costs a read. */
export interface ProjectSource {
  /** The entries of a directory that may be directories. */
  names(directory: string): Promise<string[]>;
  text(file: string, maxBytes: number): Promise<string>;
  /** The address of `origin` in a git configuration file, or `null` when it has none. */
  origin(config: string): Promise<string | null>;
  picture: typeof readProjectPresentationAsset;
}

export const machineSource: ProjectSource = {
  names: async (directory) =>
    readdirSync(directory, { withFileTypes: true })
      .filter((entry) => !entry.isFile())
      .map((entry) => entry.name)
      .sort(),
  // The file itself: the bounded reader refuses a link, and a passport may be one.
  text: async (file, maxBytes) => readBoundedRegularFile(realpathSync(file), maxBytes),
  // The file is named, so git neither searches the directories above a broken checkout nor
  // refuses one that belongs to another account.
  origin: async (config) => {
    const answer = await gitQuery(
      path.dirname(config),
      ['config', '--file', config, '--includes', '--get', 'remote.origin.url'],
      GIT_ORIGIN_MAX_BYTES,
    );
    return answer === null ? null : new TextDecoder().decode(answer).trim();
  },
  picture: readProjectPresentationAsset,
};

/** The directory itself with links resolved: its neighbours are those of the place it really is. */
function realDirectory(directory: string): string | null {
  if (!path.isAbsolute(directory) || !isDirectory(directory)) return null;
  try {
    return realpathSync(directory);
  } catch {
    // tolerates: a directory removed between the two questions; it is in no project.
    return null;
  }
}

const isCheckout = (directory: string): boolean => isThere(path.join(directory, '.git'));

/** The root of the checkout a directory is in: the nearest one upwards that holds `.git`. */
function checkoutRoot(directory: string): string | null {
  for (let at = directory; ; at = path.dirname(at)) {
    if (isCheckout(at)) return at;
    if (path.dirname(at) === at) return null;
  }
}

const facePlace = (checkout: ProjectCheckout): number =>
  checkout.current ? 0 : checkout.role === 'source' ? 1 : 2;

/** Own checkout, then the project's source, then the rest by name. */
const faceOrder = (checkouts: readonly ProjectCheckout[]): string[] =>
  checkouts.toSorted((a, b) => facePlace(a) - facePlace(b)).map(({ dir }) => dir);

/** Whose a directory is, and the checkouts to ask for a face, first to last. */
interface Located {
  readonly project: string | null;
  readonly repository: string | null;
  readonly checkouts: ProjectCheckout[];
  readonly faces: readonly string[];
}

interface FoundFace {
  readonly face: ProjectFace;
  readonly root: string;
  readonly asset: string | undefined;
}

/** A working half: a declaration that names a project and the source it speaks for. */
type WorkingHalf = ProjectDeclaration & {
  readonly project: string;
  readonly source: string;
};

const isWorkingHalf = (
  declaration: ProjectDeclaration | null,
): declaration is WorkingHalf =>
  declaration !== null && declaration.project !== null && declaration.source !== null;

export interface ProjectReader {
  describe(directory: string): Promise<ProjectDescription>;
  picture(directory: string, sha256: string): Promise<ProjectPictureContent | null>;
}

/**
 * Reads whose a directory is, and remembers what it read by the files it read it from: a call that
 * finds them unchanged asks only `stat`.
 */
export function createProjectReader(
  source: ProjectSource = machineSource,
): ProjectReader {
  const listings = createFileMemory<string[]>();
  const declarations = createFileMemory<ProjectDeclaration>();
  const pointers = createFileMemory<string>();
  const origins = createFileMemory<string>();
  const pictures = createFileMemory<ProjectPicture>();

  const directoriesIn = async (directory: string): Promise<string[]> =>
    ((await listings(directory, () => source.names(directory))) ?? []).map((name) =>
      path.join(directory, name),
    );

  const declarationOf = (root: string): Promise<ProjectDeclaration | null> => {
    const file = path.join(root, PASSPORT);
    return declarations(file, async () =>
      parseProjectDeclaration(await source.text(file, PASSPORT_MAX_BYTES)),
    );
  };

  const pointerAt = (file: string): Promise<string | null> =>
    pointers(file, () => source.text(file, GIT_POINTER_MAX_BYTES));

  /**
   * The file a checkout's remotes are written in. The `.git` of a worktree or a submodule is a
   * file that names its own directory, and a worktree's remotes are those of its repository.
   */
  async function gitConfigOf(root: string): Promise<string | null> {
    const dotGit = path.join(root, '.git');
    if (isDirectory(dotGit)) return path.join(dotGit, 'config');
    const own = /^gitdir:\s*(.+)$/m.exec((await pointerAt(dotGit)) ?? '')?.[1]?.trim();
    if (own === undefined) return null;
    const gitDirectory = path.resolve(root, own);
    const common = await pointerAt(path.join(gitDirectory, 'commondir'));
    return path.join(path.resolve(gitDirectory, common?.trim() ?? '.'), 'config');
  }

  async function originOf(root: string): Promise<string | null> {
    const config = await gitConfigOf(root);
    return config === null ? null : origins(config, () => source.origin(config));
  }

  async function repositoryOf(root: string): Promise<string | null> {
    const declared = (await declarationOf(root))?.repository ?? null;
    if (declared !== null) return declared;
    const origin = await originOf(root);
    return origin === null ? null : repositoryKey(origin);
  }

  /** The declarations in a directory that speak for another repository. */
  async function halvesIn(directory: string): Promise<WorkingHalf[]> {
    const found = await Promise.all((await directoriesIn(directory)).map(declarationOf));
    return found.filter(isWorkingHalf);
  }

  /** Its own `identity.project`; failing that, the one project its working halves agree on. */
  async function projectOfCheckout(
    root: string,
    halves: readonly WorkingHalf[],
  ): Promise<string | null> {
    const own = await declarationOf(root);
    if (own?.project != null) return own.project;
    // Asked only now: most checkouts have no such neighbour, and the origin costs a process.
    if (halves.length === 0) return null;
    const repository = own?.repository ?? originPath((await originOf(root)) ?? '');
    if (repository === null) return null;
    const named = new Set(
      halves
        .filter((half) => namesRepository(half.source, repository))
        .map((half) => half.project),
    );
    const [project = null] = named;
    return named.size === 1 ? project : null;
  }

  /** The project every checkout in a folder belongs to; one that belongs elsewhere settles it. */
  async function projectOfFolder(
    checkouts: readonly string[],
    halves: readonly WorkingHalf[],
  ): Promise<string | null> {
    let project: string | null = null;
    for (const root of checkouts) {
      const named = await projectOfCheckout(root, halves);
      if (named === null || (project !== null && named !== project)) return null;
      project = named;
    }
    return project;
  }

  async function locate(directory: string): Promise<Located> {
    const real = realDirectory(directory);
    if (real === null)
      return { project: null, repository: null, checkouts: [], faces: [] };
    const root = checkoutRoot(real);
    const repository = root === null ? null : await repositoryOf(root);
    const folder = root === null ? real : path.dirname(root);
    const halves = await halvesIn(folder);
    const neighbours = async () => (await directoriesIn(folder)).filter(isCheckout);
    const project =
      root === null
        ? await projectOfFolder(await neighbours(), halves)
        : await projectOfCheckout(root, halves);
    // A checkout that names no project still looks like what it declares.
    if (project === null)
      return { project, repository, checkouts: [], faces: root === null ? [] : [root] };
    const checkouts: ProjectCheckout[] = [];
    for (const dir of await neighbours()) {
      if ((await projectOfCheckout(dir, halves)) !== project) continue;
      const declaration = await declarationOf(dir);
      checkouts.push({
        dir,
        repository: await repositoryOf(dir),
        role:
          declaration?.role ??
          (declaration?.source == null ? 'source' : 'private-workspace'),
        current: dir === root,
      });
    }
    return { project, repository, checkouts, faces: faceOrder(checkouts) };
  }

  function pictureOf(root: string, asset: string): Promise<ProjectPicture | null> {
    return pictures(path.join(root, asset), async () => {
      try {
        const { bytes, mediaType } = await source.picture({ root, asset });
        return { sha256: sha256Hex(bytes), bytes: bytes.length, mediaType };
      } catch (error) {
        // tolerates: a picture the passport format refuses; the icon and the name stand without it.
        // A file that could not be read is no verdict on the picture: it is asked again.
        if (
          error instanceof ProjectPresentationAssetError &&
          error.reason !== 'asset-not-a-file'
        )
          return null;
        throw error;
      }
    });
  }

  async function faceAt(root: string): Promise<FoundFace | null> {
    const declared = (await declarationOf(root))?.presentation ?? null;
    if (declared === null) return null;
    const { icon = null, shortName = null, asset } = declared;
    const picture = asset === undefined ? null : await pictureOf(root, asset);
    return { face: { icon, shortName, asset: picture }, root, asset };
  }

  /** The first checkout that shows something; a name alone is a face only when nothing is shown. */
  async function faceOf(roots: readonly string[]): Promise<FoundFace | null> {
    let named: FoundFace | null = null;
    for (const dir of roots) {
      const found = await faceAt(dir);
      if (found === null) continue;
      if (found.face.icon !== null || found.face.asset !== null) return found;
      if (found.face.shortName !== null) named ??= found;
    }
    return named;
  }

  async function productNameOf(roots: readonly string[]): Promise<string | null> {
    for (const dir of roots) {
      const name = (await declarationOf(dir))?.productName ?? null;
      if (name !== null) return name;
    }
    return null;
  }

  return {
    async describe(directory) {
      const { faces, ...found } = await locate(directory);
      const productName = found.project === null ? null : await productNameOf(faces);
      return {
        ...found,
        ...(productName === null ? {} : { productName }),
        presentation: (await faceOf(faces))?.face ?? null,
      };
    },
    async picture(directory, sha256) {
      const found = await faceOf((await locate(directory)).faces);
      const picture = found?.face.asset;
      if (found?.asset === undefined || picture == null || picture.sha256 !== sha256)
        return null;
      const { root, asset } = found;
      const read = await source.picture({ root, asset }).catch((error: unknown) => {
        // tolerates: a picture removed or replaced since it was described; its digest reads nothing.
        if (error instanceof ProjectPresentationAssetError) return null;
        throw error;
      });
      // Rewritten between the two reads: these bytes are another picture.
      if (read === null || sha256Hex(read.bytes) !== sha256) return null;
      return { ...picture, content: read.bytes };
    },
  };
}
