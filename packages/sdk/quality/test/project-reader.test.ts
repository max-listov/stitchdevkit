import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  describeProject,
  invalidateProjectCache,
  readProjectPicture,
} from 'stitchdevkit/project';
import {
  type ProjectDescription,
  ProjectDescriptionSchema,
  type ProjectFace,
} from 'stitchdevkit/project/browser';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { moduleSpecifiers } from '../../src/module-specifiers.ts';
import { createFileMemory, statOf } from '../src/project/file-memory.ts';
import {
  createProjectReader,
  machineSource,
  type ProjectReaderOptions,
  type ProjectSource,
} from '../src/project/reader.ts';

const tempRoot = temporaryRoots();

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const OTHER = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9]);

const git = (...args: string[]) => requireProcess(['git', ...args], import.meta.dir);

async function passport(directory: string, content: unknown): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, '.passport.json'),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

/** A checkout known only by its `.git`: what it is, it says itself or its neighbour does. */
async function checkout(directory: string, content?: unknown): Promise<string> {
  await mkdir(path.join(directory, '.git'), { recursive: true });
  if (content !== undefined) await passport(directory, content);
  return directory;
}

async function cloneOf(directory: string, origin: string): Promise<string> {
  await git('init', '-q', directory);
  await git('-C', directory, 'remote', 'add', 'origin', origin);
  return directory;
}

/** A project folder: a source with an origin and no declaration, and its working half. */
async function pair(half: Record<string, unknown> = {}) {
  const folder = path.join(await tempRoot('project-reader-'), 'atlas');
  const source = await cloneOf(
    path.join(folder, 'atlas'),
    'git@example.com:acme/atlas.git',
  );
  const work = await checkout(path.join(folder, 'atlas-work'), {
    identity: { repositoryId: 'acme/atlas-work', project: 'atlas' },
    source: { repositoryId: 'Acme/Atlas' },
    ...half,
  });
  return { folder, source, work };
}

const projectOf = async (directory: string) => (await describeProject(directory)).project;

const NOTHING: ProjectDescription = {
  project: null,
  repository: null,
  checkouts: [],
  presentation: null,
};

describe('the project of a directory', () => {
  test('a source that says nothing shows the project, checkouts and face of its half', async () => {
    const { folder, source, work } = await pair({
      presentation: { version: 1, asset: 'face.png', shortName: 'At' },
    });
    await writeFile(path.join(work, 'face.png'), PNG);
    const presentation: ProjectFace = {
      icon: null,
      shortName: 'At',
      asset: { sha256: sha256Hex(PNG), bytes: PNG.length, mediaType: 'image/png' },
    };
    const inside = path.join(source, 'packages/core');
    await mkdir(inside, { recursive: true });
    const row = (dir: string, repository: string, role: string, current: boolean) => ({
      dir,
      repository,
      role,
      current,
    });
    const answer = await describeProject(inside);
    const release = { repository: 'acme/atlas', visibility: null };
    expect(answer).toEqual({
      project: 'atlas',
      release,
      repository: 'acme/atlas',
      checkouts: [
        row(source, 'acme/atlas', 'source', true),
        row(work, 'acme/atlas-work', 'private-workspace', false),
      ],
      presentation,
    });
    expect(ProjectDescriptionSchema.parse(answer)).toEqual(answer);
    expect(await describeProject(folder)).toEqual({
      project: 'atlas',
      release,
      repository: null,
      checkouts: [
        row(source, 'acme/atlas', 'source', false),
        row(work, 'acme/atlas-work', 'private-workspace', false),
      ],
      presentation,
    });
    const picture = await readProjectPicture(source, sha256Hex(PNG));
    expect(picture?.content).toEqual(Buffer.from(PNG));
    expect(picture?.mediaType).toBe('image/png');
  });

  test('two halves that name different projects for one source name none', async () => {
    const { folder, source } = await pair();
    const second = path.join(folder, 'other-work');
    const declares = (project: string) => ({
      identity: { repositoryId: 'acme/other-work', project },
      source: { repositoryId: 'acme/atlas' },
    });
    await checkout(second, declares('borealis'));
    expect(await projectOf(source)).toBeNull();
    expect(await projectOf(folder)).toBeNull();
    await passport(second, declares('atlas'));
    invalidateProjectCache(second);
    expect(await projectOf(source)).toBe('atlas');
  });

  test("a checkout's own word outranks its neighbour's, and a neighbour by name alone is nobody's half", async () => {
    const { source, work } = await pair();
    await passport(source, {
      identity: { repositoryId: 'acme/atlas', project: 'borealis' },
    });
    expect(await projectOf(source)).toBe('borealis');
    await rm(path.join(source, '.passport.json'));
    await passport(work, {
      identity: { repositoryId: 'acme/atlas-work', project: 'atlas' },
    });
    invalidateProjectCache(source);
    expect(await projectOf(source)).toBeNull();
  });

  test('a folder with one checkout that belongs elsewhere, or nowhere, is in no project', async () => {
    const { folder, source } = await pair();
    const stranger = await checkout(path.join(folder, 'stranger'));
    expect(await projectOf(folder)).toBeNull();
    await passport(stranger, { identity: { repositoryId: 'acme/s', project: 'other' } });
    expect(await projectOf(folder)).toBeNull();
    // The checkouts of a project are its own, whatever else lies beside them.
    expect((await describeProject(source)).checkouts).toHaveLength(2);
  });

  test('a declaration counts only at the root of a checkout, and nothing is guessed', async () => {
    const root = await tempRoot('project-reader-none-');
    await passport(root, { identity: { repositoryId: 'acme/up', project: 'up' } });
    const plain = path.join(root, 'plain');
    await mkdir(plain);
    for (const directory of [plain, path.join(root, 'absent'), '', '.', 'packages'])
      expect(await describeProject(directory)).toEqual(NOTHING);
    const silent = await checkout(path.join(root, 'atlas'));
    await checkout(path.join(root, 'atlas-dev'));
    expect(await describeProject(silent)).toEqual(NOTHING);
  });

  test('a field this version refuses is not declared, and the others stand', async () => {
    const root = await checkout(path.join(await tempRoot('project-reader-odd-'), 'a'));
    const project = 'atlas';
    for (const refused of ['a/b', 'x'.repeat(201), '', '  ', 7, null]) {
      await passport(root, { identity: { repositoryId: 'acme/a', project: refused } });
      invalidateProjectCache(root);
      expect(await describeProject(root)).toMatchObject({
        project: null,
        repository: 'acme/a',
      });
    }
    for (const text of ['[]', 'null', '{ not json', '{"identity": 3}']) {
      await passport(root, text);
      invalidateProjectCache(root);
      expect(await describeProject(root)).toEqual(NOTHING);
    }
    await passport(
      root,
      `{ // a comment\n "identity": ${JSON.stringify({ project, role: 'newer-role' })}, "rules": {"unknown": 1}, "presentation": {"version": 9} }`,
    );
    invalidateProjectCache(root);
    expect(await describeProject(root)).toMatchObject({
      project,
      checkouts: [{ role: 'newer-role' }],
      presentation: null,
    });
  });
});

describe('the repository of a checkout', () => {
  test('a worktree and a submodule are read where git keeps their remotes', async () => {
    const root = await tempRoot('project-reader-git-');
    const main = await cloneOf(path.join(root, 'main'), 'git@example.com:acme/main.git');
    const identity = ['-c', 'user.name=a', '-c', 'user.email=a@example.com'];
    await git('-C', main, ...identity, 'commit', '-q', '--allow-empty', '-m', 'first');
    const tree = path.join(root, 'tree');
    await git('-C', main, 'worktree', 'add', '-q', tree);
    // sleeps: past the window in which a changed file is always read again, so only the memory answers.
    await Bun.sleep(80);
    invalidateProjectCache(tree);
    expect((await describeProject(tree)).repository).toBe('acme/main');
    await git(
      '-C',
      main,
      'remote',
      'set-url',
      'origin',
      'https://example.com/acme/moved',
    );
    invalidateProjectCache(tree);
    expect((await describeProject(tree)).repository).toBe('acme/moved');

    const module = path.join(root, 'module');
    await cloneOf(path.join(root, 'kept'), 'git@example.com:acme/module.git');
    await mkdir(module);
    await writeFile(path.join(module, '.git'), 'gitdir: ../kept/.git\n');
    expect((await describeProject(module)).repository).toBe('acme/module');
  });

  test('a broken checkout does not take the origin of the repository above it', async () => {
    const outer = await cloneOf(
      await tempRoot('project-reader-outer-'),
      'git@example.com:acme/outer.git',
    );
    const inner = await checkout(path.join(outer, 'inner'));
    expect((await describeProject(inner)).repository).toBeNull();
    expect((await describeProject(outer)).repository).toBe('acme/outer');
  });

  test('a source inside nested groups is paired by its whole path and by owner and name', async () => {
    const root = await tempRoot('project-reader-nested-');
    const source = await cloneOf(
      path.join(root, 'api'),
      'https://example.com/group/sub/api.git',
    );
    const declared: Array<[string, string | null]> = [
      ['group/sub/api', 'atlas'],
      ['sub/api', 'atlas'],
      ['api', null],
      ['b/api', null],
    ];
    for (const [repositoryId, project] of declared) {
      await checkout(path.join(root, 'work'), {
        identity: { repositoryId: 'group/work', project: 'atlas' },
        source: { repositoryId },
      });
      invalidateProjectCache(root);
      expect(await projectOf(source)).toBe(project);
    }
  });
});

describe('the face of a project', () => {
  const icon = (name: string) => ({
    presentation: { version: 1, icon: `lucide:${name}` },
  });

  test("own checkout first, then the project's source, then the others by name", async () => {
    const folder = path.join(await tempRoot('project-reader-face-'), 'atlas');
    const named = (name: string, extra: object) =>
      checkout(path.join(folder, name), {
        identity: { repositoryId: `acme/${name}`, project: 'atlas', ...extra },
        ...icon(name),
      });
    const bot = await named('a-bot', { role: 'product-companion' });
    const site = await named('b-site', { role: 'product-companion' });
    const source = await named('c-source', {});
    const faceOf = async (directory: string) =>
      (await describeProject(directory)).presentation?.icon;
    expect(await faceOf(site)).toBe('lucide:b-site');
    expect(await faceOf(folder)).toBe('lucide:c-source');
    await rm(source, { recursive: true });
    expect(await faceOf(folder)).toBe('lucide:a-bot');
    await rm(bot, { recursive: true });
    expect(await faceOf(folder)).toBe('lucide:b-site');
  });

  test('the product is called what its checkouts declare, in the order of the face, and never by its key', async () => {
    const folder = path.join(await tempRoot('project-reader-name-'), 'atlas');
    const source = await checkout(path.join(folder, 'atlas'), {
      identity: {
        repositoryId: 'acme/atlas',
        project: 'atlas',
        productName: 'Atlas One',
      },
    });
    const half = (identity: object) => ({
      identity: { repositoryId: 'acme/atlas-dev', project: 'atlas', ...identity },
      source: { repositoryId: 'acme/atlas' },
    });
    const work = await checkout(path.join(folder, 'atlas-dev'), half({}));
    const nameOf = async (directory: string) => {
      const answer = await describeProject(directory);
      expect(ProjectDescriptionSchema.parse(answer)).toEqual(answer);
      return answer.productName;
    };
    for (const directory of [source, work, folder])
      expect(await nameOf(directory)).toBe('Atlas One');

    /* Its own word first; a name the passport refuses is not declared. */
    await passport(work, half({ productName: 'Atlas Workshop' }));
    expect(await nameOf(work)).toBe('Atlas Workshop');
    expect(await nameOf(source)).toBe('Atlas One');
    await passport(work, half({ productName: '  ' }));
    expect(await nameOf(work)).toBe('Atlas One');

    /* Nobody declares one: the field is absent, not filled from the key or the folder. */
    await passport(source, {
      identity: { repositoryId: 'acme/atlas', project: 'atlas' },
    });
    expect(await describeProject(source)).not.toHaveProperty('productName');
    expect(await describeProject(path.dirname(folder))).not.toHaveProperty('productName');
  });

  test('a name alone gives way to a checkout that shows something, and stands when none does', async () => {
    const { source, work } = await pair(icon('wrench'));
    await passport(source, {
      identity: { repositoryId: 'acme/atlas' },
      presentation: { version: 1, shortName: 'At' },
    });
    expect((await describeProject(source)).presentation?.icon).toBe('lucide:wrench');
    await passport(work, {
      identity: { repositoryId: 'acme/atlas-work', project: 'atlas' },
      source: { repositoryId: 'acme/atlas' },
    });
    expect((await describeProject(source)).presentation).toEqual({
      icon: null,
      shortName: 'At',
      asset: null,
    });
  });

  test('a checkout that names no project shows its own face, and lends it to nobody', async () => {
    const root = await tempRoot('project-reader-alone-');
    const alone = await checkout(path.join(root, 'kit'), {
      identity: { repositoryId: 'acme/kit' },
      presentation: { version: 1, icon: 'lucide:box', asset: 'face.png' },
    });
    await writeFile(path.join(alone, 'face.png'), PNG);
    const inside = path.join(alone, 'src');
    await mkdir(inside);
    for (const directory of [alone, inside]) {
      expect(await describeProject(directory)).toEqual({
        release: { repository: 'acme/kit', visibility: null },
        project: null,
        repository: 'acme/kit',
        checkouts: [],
        presentation: {
          icon: 'lucide:box',
          shortName: null,
          asset: { sha256: sha256Hex(PNG), bytes: PNG.length, mediaType: 'image/png' },
        },
      });
      expect((await readProjectPicture(directory, sha256Hex(PNG)))?.content).toEqual(
        Buffer.from(PNG),
      );
    }
    const nested = await checkout(path.join(alone, 'vendor/other'));
    const beside = await checkout(path.join(root, 'beside'));
    for (const directory of [nested, beside, root])
      expect(await describeProject(directory)).toEqual(NOTHING);
  });

  test('a refused picture leaves the icon, and its bytes are not served', async () => {
    const { folder, source, work } = await pair({
      presentation: { version: 1, icon: 'lucide:rocket', asset: 'face.png' },
    });
    const picture = path.join(work, 'face.png');
    const outside = path.join(folder, '..', 'outside.png');
    await writeFile(outside, PNG);
    await symlink(outside, picture);
    const shown = async () => (await describeProject(source)).presentation;
    expect(await shown()).toEqual({
      icon: 'lucide:rocket',
      shortName: null,
      asset: null,
    });
    expect(await readProjectPicture(source, sha256Hex(PNG))).toBeNull();
    for (const refused of [
      'not a picture',
      Buffer.concat([PNG, Buffer.alloc(262_144)]),
    ]) {
      await rm(picture);
      await writeFile(picture, refused);
      invalidateProjectCache(work);
      expect((await shown())?.asset).toBeNull();
    }
    await writeFile(picture, PNG);
    invalidateProjectCache(work);
    expect((await shown())?.asset?.sha256).toBe(sha256Hex(PNG));
  });
});

describe('what a second call costs and what it sees', () => {
  /** The machine's source with every read and stat counted. */
  function counted(options: ProjectReaderOptions = {}) {
    const reads: string[] = [];
    const stats: string[] = [];
    const source: ProjectSource = {
      names: (directory) => {
        reads.push(`names ${directory}`);
        return machineSource.names(directory);
      },
      text: (file, maxBytes) => {
        reads.push(`text ${file}`);
        return machineSource.text(file, maxBytes);
      },
      origin: (config) => {
        reads.push(`git ${config}`);
        return machineSource.origin(config);
      },
      picture: (input) => {
        reads.push(`picture ${input.asset}`);
        return machineSource.picture(input);
      },
    };
    const reader = createProjectReader(source, {
      ...options,
      stat: (file) => {
        stats.push(file);
        return (options.stat ?? statOf)(file);
      },
    });
    return { reads, stats, reader };
  }

  test('a call that finds nothing changed reads nothing and starts no process', async () => {
    const { folder, source, work } = await pair({
      presentation: { version: 1, asset: 'face.png' },
    });
    await writeFile(path.join(work, 'face.png'), PNG);
    const { reads, stats, reader } = counted();
    const pass = () => Promise.all([source, work, folder].map(reader.describe));
    // sleeps: the window in which a file changed this recently is read again on purpose.
    await Bun.sleep(80);
    const first = await pass();
    expect(reads.filter((read) => read.startsWith('git '))).toHaveLength(1);
    expect(reads).toContain('picture face.png');
    expect(stats.length).toBeGreaterThan(0);
    reads.length = 0;
    stats.length = 0;
    expect(await pass()).toEqual(first);
    expect(reads).toEqual([]);
    expect(stats).toEqual([]);

    // The control: after invalidation, a rewritten passport is read again, and only it.
    const declaration = path.join(work, '.passport.json');
    await writeFile(declaration, `${await readFile(declaration, 'utf8')}\n`);
    reader.invalidate(work);
    await pass();
    expect(new Set(reads)).toEqual(new Set([`text ${declaration}`]));
  });

  test('repeated calls within TTL execute zero statSync (red control against uncached mode)', async () => {
    const { folder, source, work } = await pair();
    const absent = path.join(folder, 'does-not-exist');
    // Populate sibling folders without .git or .passport.json to exercise negative caching in halvesIn/isCheckout.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => mkdir(path.join(folder, `plain-${i}`))),
    );

    let clock = 10_000;
    const cached = counted({ ttlMs: 5_000, now: () => clock });
    const first = await cached.reader.describe(source);
    expect(first.project).toBe('atlas');
    expect(await cached.reader.describe(absent)).toEqual(NOTHING);
    const initialStats = cached.stats.length;
    expect(initialStats).toBeGreaterThan(40);

    // Within TTL: repeated queries to the checkout, its sibling, parent folder and absent path make zero stat calls.
    cached.stats.length = 0;
    for (let i = 0; i < 10; i += 1) {
      expect((await cached.reader.describe(source)).project).toBe('atlas');
      expect((await cached.reader.describe(absent)).project).toBeNull();
    }
    expect(cached.stats).toHaveLength(0);

    // Negative/red control: disabling TTL repeats dozens of statSync calls on every single pass.
    const uncached = counted({ ttlMs: 0, now: () => clock });
    await uncached.reader.describe(source);
    uncached.stats.length = 0;
    for (let i = 0; i < 10; i += 1) {
      await uncached.reader.describe(source);
      await uncached.reader.describe(absent);
    }
    expect(uncached.stats.length).toBeGreaterThanOrEqual(initialStats * 5);

    // After TTL expires, statSync runs again and picks up filesystem changes.
    await passport(work, {
      identity: { repositoryId: 'acme/atlas-work', project: 'cedar' },
      source: { repositoryId: 'acme/atlas' },
    });
    clock += 5_001;
    cached.stats.length = 0;
    expect((await cached.reader.describe(source)).project).toBe('cedar');
    expect(cached.stats.length).toBeGreaterThan(0);
  });

  test('scoped invalidation refreshes affected siblings without evicting unrelated projects, and cache stays bounded', async () => {
    const root = await tempRoot('project-reader-invalidate-');
    const alpha = await checkout(path.join(root, 'alpha/repo'), {
      identity: { repositoryId: 'acme/alpha', project: 'alpha' },
    });
    const beta = await checkout(path.join(root, 'beta/repo'), {
      identity: { repositoryId: 'acme/beta', project: 'beta' },
    });

    const clock = 20_000;
    const { stats, reader } = counted({ ttlMs: 5_000, now: () => clock });
    expect((await reader.describe(alpha)).project).toBe('alpha');
    expect((await reader.describe(beta)).project).toBe('beta');

    await passport(alpha, {
      identity: { repositoryId: 'acme/alpha', project: 'alpha-two' },
    });
    reader.invalidate(alpha);
    stats.length = 0;
    expect((await reader.describe(beta)).project).toBe('beta');
    expect(stats).toHaveLength(0);
    expect((await reader.describe(alpha)).project).toBe('alpha-two');
    expect(stats.length).toBeGreaterThan(0);

    // Bounded size control: visiting more directories than maxEntries evicts older entries instead of growing unbounded.
    const bounded = counted({ ttlMs: 5_000, maxEntries: 6, now: () => clock });
    const many = Array.from({ length: 15 }, (_, i) => path.join(root, `absent-${i}`));
    for (const dir of many) await bounded.reader.describe(dir);
    bounded.stats.length = 0;
    // The newest entry stays cached; the oldest entry was evicted and must re-stat.
    const newest = many.at(-1);
    const oldest = many[0];
    if (newest === undefined || oldest === undefined) throw new Error('expected paths');
    await bounded.reader.describe(newest);
    expect(bounded.stats).toHaveLength(0);
    await bounded.reader.describe(oldest);
    expect(bounded.stats.length).toBeGreaterThan(0);
  });

  test('a checkout made beside neighbours already read is in its own answer at once', async () => {
    const root = await tempRoot('project-reader-newcomer-');
    const says = (repository: string, icon: string) => ({
      identity: { repositoryId: `acme/${repository}`, project: 'atlas' },
      presentation: { version: 1, icon },
    });
    const first = await checkout(
      path.join(root, 'b-first'),
      says('first', 'lucide:rocket'),
    );
    // sleeps: past the window in which a listing is not remembered; only a remembered one is old.
    await Bun.sleep(80);
    const clock = 30_000;
    const reader = createProjectReader(machineSource, { ttlMs: 5_000, now: () => clock });
    expect((await reader.describe(first)).checkouts).toHaveLength(1);

    const second = await checkout(
      path.join(root, 'a-second'),
      says('second', 'lucide:anchor'),
    );
    const found = await reader.describe(second);
    expect(found.project).toBe('atlas');
    expect(found.presentation?.icon).toBe('lucide:anchor');
    expect(found.checkouts.map(({ dir, current }) => ({ dir, current }))).toEqual([
      { dir: second, current: true },
      { dir: first, current: false },
    ]);
  });

  test('an answer git did not give is asked for again', async () => {
    const { source } = await pair();
    let answers = false;
    const reader = createProjectReader({
      ...machineSource,
      origin: async (config) => {
        if (!answers) throw new Error('deadline');
        return machineSource.origin(config);
      },
    });
    // sleeps: past the window in which nothing is remembered, so only the failure can be the reason.
    await Bun.sleep(80);
    expect(await reader.describe(source)).toEqual(NOTHING);
    answers = true;
    expect(await reader.describe(source)).toMatchObject({
      project: 'atlas',
      repository: 'acme/atlas',
    });
  });

  test('a rewritten passport, picture and a new neighbour are seen after invalidation', async () => {
    const { folder, source, work } = await pair();
    await rm(work, { recursive: true });
    invalidateProjectCache(folder);
    expect(await projectOf(source)).toBeNull();
    // Same size and written at once, so only the change itself can tell them apart.
    for (const project of ['atlas', 'borea', 'cedar', 'delta']) {
      await checkout(work, {
        identity: { repositoryId: 'acme/atlas-work', project },
        source: { repositoryId: 'acme/atlas' },
        presentation: { version: 1, asset: 'face.png' },
      });
      invalidateProjectCache(work);
      expect(await projectOf(source)).toBe(project);
    }
    const picture = path.join(work, 'face.png');
    const shown = async () => (await describeProject(folder)).presentation?.asset?.sha256;
    for (const bytes of [PNG, OTHER, PNG]) {
      await writeFile(path.join(work, 'next.png'), bytes);
      await rename(path.join(work, 'next.png'), picture);
      invalidateProjectCache(work);
      expect(await shown()).toBe(sha256Hex(bytes));
    }
    expect(await readProjectPicture(source, sha256Hex(OTHER))).toBeNull();
    expect(await readProjectPicture(source, sha256Hex(PNG))).not.toBeNull();
    await git('-C', source, 'remote', 'set-url', 'origin', 'git@example.com:acme/x.git');
    invalidateProjectCache(source);
    expect(await describeProject(source)).toMatchObject({
      project: null,
      repository: 'acme/x',
    });
  });
});

describe('the memory of a file', () => {
  test('a file changed a moment ago is read again, and remembered once its change has aged', async () => {
    const file = path.join(await tempRoot('project-reader-memory-'), 'file');
    const memory = createFileMemory<number>();
    let reads = 0;
    const ask = () => memory(file, async () => ++reads);
    expect(await ask()).toBeNull();
    await writeFile(file, 'one');
    // Two writes inside one tick of a coarse file clock leave the same stamp.
    expect([await ask(), await ask()]).toEqual([1, 2]);
    // sleeps: the window after which a stamp may stand for the content.
    await Bun.sleep(80);
    expect([await ask(), await ask()]).toEqual([3, 3]);
    await writeFile(file, 'two');
    expect(await ask()).toBe(4);
    await rm(file);
    expect(await ask()).toBeNull();
  });
});

describe('what importing the reader brings', () => {
  test('a handful of modules, Node built-ins, zod and the process runner', async () => {
    const entry = path.join(import.meta.dir, '../src/project-entry.ts');
    const seen = new Set<string>();
    const bare = new Set<string>();
    const queue = [entry];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      for (const edge of moduleSpecifiers(file, await readFile(file, 'utf8'))) {
        if (edge.typeOnly || edge.value.startsWith('node:')) continue;
        if (edge.value.startsWith('.'))
          queue.push(path.resolve(path.dirname(file), edge.value));
        else bare.add(edge.value);
      }
    }
    // The passport format, the backlog contract and the parsers behind them stay out.
    expect(seen.size).toBeLessThan(30);
    expect([...bare].sort()).toEqual(['stitchkit/process', 'zod']);
  });
});
