import { type BigIntStats, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { gitQuery } from '../git-query.ts';
import {
  ProjectPresentationAssetError,
  readProjectPresentationAsset,
} from '../passport-presentation.ts';
import { type ProjectDeclaration, parseProjectDeclaration } from './declaration.ts';
import { createFileMemory, statOf } from './file-memory.ts';
import { namesRepository, originPath, repositoryKey } from './origin.ts';
import type {
  ProjectCheckout,
  ProjectDescription,
  ProjectFace,
  ProjectPicture,
  ProjectRelease,
} from './schema.ts';
import { createProjectCache, DEFAULT_CACHE_MAX_ENTRIES } from './ttl-cache.ts';

const PASSPORT = '.passport.json';
const PASSPORT_MAX_BYTES = 1_048_576;
/** A `gitdir:` line or a relative path. */
const GIT_POINTER_MAX_BYTES = 65_536;
const GIT_ORIGIN_MAX_BYTES = 65_536;
/** Short TTL for stat, realpath, halves and locate caches to avoid repeated `statSync` bursts. */
const DEFAULT_PROJECT_READER_TTL_MS = 5_000;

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

export interface ProjectReaderOptions {
  /** Positive TTL in ms for `stat`, `realpath`, `halvesIn` and `locate`. Set `0` to disable. */
  readonly ttlMs?: number;
  /** Negative TTL in ms for absent paths, non-checkouts and empty halves. Defaults to `ttlMs`. */
  readonly negativeTtlMs?: number;
  /** Maximum entries per cache table. Defaults to 4,096. */
  readonly maxEntries?: number;
  /** Clock used for TTL checks; defaults to `Date.now`. */
  readonly now?: () => number;
  /** File-metadata reader; defaults to `statOf` (`statSync`). */
  readonly stat?: (file: string) => BigIntStats | null;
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

const facePlace = (checkout: ProjectCheckout): number =>
  checkout.current ? 0 : checkout.role === 'source' ? 1 : 2;

/** Own checkout, then the project's source, then the rest by name. */
const faceOrder = (checkouts: readonly ProjectCheckout[]): string[] =>
  checkouts.toSorted((a, b) => facePlace(a) - facePlace(b)).map(({ dir }) => dir);

/** The role a checkout declares, else the one its form gives it. */
const roleOf = (declaration: ProjectDeclaration | null): string =>
  declaration?.role ?? (declaration?.source == null ? 'source' : 'private-workspace');

const VISIBILITY = {
  'public-source': 'public',
  'own-private': 'private',
  'client-source': null,
} as const;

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
  /** Drop cached TTL entries globally or for paths overlapping `directory`. */
  invalidate(directory?: string): void;
}

/**
 * Reads whose a directory is, remembers parsed files by metadata stamp, and bounds repeated
 * `statSync`/`realpathSync`/`halvesIn`/`locate` lookups with a short TTL and negative cache.
 */
export function createProjectReader(
  source: ProjectSource = machineSource,
  options: ProjectReaderOptions = {},
): ProjectReader {
  const ttlMs = options.ttlMs ?? DEFAULT_PROJECT_READER_TTL_MS;
  const negativeTtlMs = options.negativeTtlMs ?? ttlMs;
  const maxEntries = options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
  const cache = createProjectCache<WorkingHalf, Located>({
    ttlMs,
    negativeTtlMs,
    maxEntries,
    now: options.now ?? Date.now,
    readStat: options.stat ?? statOf,
  });

  const isCheckout = (directory: string): boolean =>
    cache.isThere(path.join(directory, '.git'));

  const checkoutRoot = (directory: string): string | null => {
    for (let at = directory; ; at = path.dirname(at)) {
      if (isCheckout(at)) return at;
      if (path.dirname(at) === at) return null;
    }
  };

  const memoryOptions = {
    maxEntries,
    stat: cache.stat,
    onReadError: cache.noteReadError,
  };
  const listings = createFileMemory<string[]>(memoryOptions);
  const declarations = createFileMemory<ProjectDeclaration>(memoryOptions);
  const pointers = createFileMemory<string>(memoryOptions);
  const origins = createFileMemory<string>(memoryOptions);
  const pictures = createFileMemory<ProjectPicture>(memoryOptions);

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
    if (cache.isDirectory(dotGit)) return path.join(dotGit, 'config');
    const own = /^gitdir:\s*(.+)$/m.exec((await pointerAt(dotGit)) ?? '')?.[1]?.trim();
    if (own === undefined) return null;
    const gitDirectory = path.resolve(root, own);
    const pointer = path.join(gitDirectory, 'commondir');
    const common = await pointerAt(pointer);
    const config = path.join(path.resolve(gitDirectory, common?.trim() ?? '.'), 'config');
    cache.readsOutside(root, [pointer, config]);
    return config;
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
  function halvesIn(directory: string): Promise<WorkingHalf[]> {
    return cache.halves(directory, async () => {
      const found = await Promise.all(
        (await directoriesIn(directory)).map(declarationOf),
      );
      return found.filter(isWorkingHalf);
    });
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

  async function computeLocated(real: string): Promise<Located> {
    const root = checkoutRoot(real);
    const repository = root === null ? null : await repositoryOf(root);
    const folder = root === null ? real : path.dirname(root);
    const halves = await halvesIn(folder);
    let cachedNeighbours: Promise<string[]> | null = null;
    const neighbours = () => {
      cachedNeighbours ??= directoriesIn(folder).then((dirs) => {
        // The listing may be older than this checkout, and a checkout is always among its own.
        const all = root === null || dirs.includes(root) ? dirs : [...dirs, root].sort();
        return all.filter(isCheckout);
      });
      return cachedNeighbours;
    };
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
        role: roleOf(declaration),
        current: dir === root,
      });
    }
    return { project, repository, checkouts, faces: faceOrder(checkouts) };
  }

  function locate(directory: string): Promise<Located> {
    const real = cache.realDirectory(directory);
    if (real === null)
      return Promise.resolve({
        project: null,
        repository: null,
        checkouts: [],
        faces: [],
      });
    return cache.located(real, () => computeLocated(real));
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

  /** The first of the checkouts to declare it. */
  async function declaredBy<Key extends 'about' | 'productName'>(
    roots: readonly string[],
    key: Key,
  ): Promise<ProjectDeclaration[Key] | null> {
    for (const dir of roots) {
      const value = (await declarationOf(dir))?.[key] ?? null;
      if (value !== null) return value;
    }
    return null;
  }

  /**
   * The source a working half speaks for, or the checkout that is a source itself, in the order given. A
   * companion or a stand is neither, and is passed over.
   */
  async function releaseOf(roots: readonly string[]): Promise<ProjectRelease | null> {
    const declared = await Promise.all(roots.map(declarationOf));
    for (const [index, dir] of roots.entries()) {
      const declaration = declared[index] ?? null;
      const role = roleOf(declaration);
      if (role !== 'source' && declaration?.source == null) continue;
      const repository = declaration?.source ?? (await repositoryOf(dir));
      if (repository === null) continue;
      const policy =
        declared.find((one) => one?.source === repository)?.sourcePolicy ??
        declared.find((one) => one?.repository === repository)?.policy ??
        null;
      return { repository, visibility: policy === null ? null : VISIBILITY[policy] };
    }
    return null;
  }

  return {
    async describe(directory) {
      const { faces, ...found } = await locate(directory);
      const productName =
        found.project === null ? null : await declaredBy(faces, 'productName');
      const about = await declaredBy(faces, 'about');
      const release = await releaseOf(faces);
      return {
        ...found,
        ...(productName === null ? {} : { productName }),
        ...(about === null ? {} : { about }),
        ...(release === null ? {} : { release }),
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
    invalidate: cache.invalidate,
  };
}
