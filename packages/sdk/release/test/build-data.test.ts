import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createDefaultBuildBoundProbe } from '../src/build/build-bounds.ts';
import {
  assertDeclaredBuildData,
  BuildDataSnapshotSchema,
  buildDataEnvironment,
  buildDataFingerprints,
  describeBuildDataVerdict,
  pinBuildDataSnapshot,
} from '../src/build/build-data.ts';
import { BUILD_IN_PLACE_BOUNDARY, resolveBuildMode } from '../src/build/build-mode.ts';
import {
  assertDeclaredBuildInputs,
  describeBuildInputVerdict,
} from '../src/build/hermetic-build.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function dataRoot(items: string): Promise<string> {
  const root = await tempRoot('devkit-build-data-');
  await mkdir(path.join(root, 'catalog'), { recursive: true });
  await writeFile(path.join(root, 'catalog', 'items.json'), items);
  return root;
}

const CATALOG = {
  id: 'catalog',
  describes: 'product catalogue rendered into static pages',
  environmentName: 'FIXTURE_CATALOG',
};

/**
 * The category nobody had named, and the contradiction it removes.
 *
 * The border used to run between code and values of place, and a build that
 * pre-renders pages from a database is neither: moving the environment out does
 * not help, because the contents of a database are not a value of place. Until
 * this existed the program asked such a project for transferable bytes it
 * physically could not produce.
 */
describe('data is the third category of build input', () => {
  test('the same data pins to the same digest, and different data does not', async () => {
    const first = await dataRoot('["a","b"]');
    const second = await dataRoot('["a","b"]');
    const third = await dataRoot('["a","b","c"]');

    const one = await pinBuildDataSnapshot({
      id: 'catalog',
      root: path.join(first, 'catalog'),
    });
    const same = await pinBuildDataSnapshot({
      id: 'catalog',
      root: path.join(second, 'catalog'),
    });
    const other = await pinBuildDataSnapshot({
      id: 'catalog',
      root: path.join(third, 'catalog'),
    });

    expect(one.digest).toBe(same.digest);
    expect(one.digest).not.toBe(other.digest);
    expect(one).toMatchObject({ files: 1, schema: 'build-data-snapshot/v1' });
    /*
     * Prefixed, so a body of data and a build input provider called `catalog`
     * cannot silently overwrite each other inside the release identity.
     */
    expect(buildDataFingerprints([one])).toEqual({
      'build-data:catalog': one.digest,
    });
  });

  test('data the node supplies and nobody declared is refused by name', () => {
    const snapshot = BuildDataSnapshotSchema.parse({
      schema: 'build-data-snapshot/v1',
      id: 'catalog',
      digest: 'a'.repeat(64),
      files: 1,
      bytes: 8,
    });
    const verdict = assertDeclaredBuildData({ declared: [], supplied: [snapshot] });
    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'build-data-undeclared',
      input: 'catalog',
    });
    /* Actionable: the name of the input, not the name of the property. */
    expect(describeBuildDataVerdict(verdict)).toContain('catalog');
    /* And a build that reads no data says so rather than printing nothing. */
    expect(
      describeBuildDataVerdict(assertDeclaredBuildData({ declared: [], supplied: [] })),
    ).toBe('no build data declared');
  });

  test('data a repository declares and the node cannot supply is refused by name', () => {
    const verdict = assertDeclaredBuildData({ declared: [CATALOG], supplied: [] });
    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'build-data-unsupplied',
      input: 'catalog',
    });
    /* The refusal prints what the data is, so the reader knows which step broke. */
    expect(describeBuildDataVerdict(verdict)).toContain(
      'product catalogue rendered into static pages',
    );
  });

  test('data that moved under a pinned release is refused by name', () => {
    const verdict = assertDeclaredBuildData({
      declared: [CATALOG],
      supplied: [
        BuildDataSnapshotSchema.parse({
          schema: 'build-data-snapshot/v1',
          id: 'catalog',
          digest: 'b'.repeat(64),
          files: 1,
          bytes: 8,
        }),
      ],
      pinned: { catalog: 'a'.repeat(64) },
    });
    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'build-data-digest-mismatch',
      input: 'catalog',
    });
  });

  test('the build reads its data by declared name and nothing else', () => {
    expect(buildDataEnvironment({ declared: [CATALOG], root: '/var/data' })).toEqual({
      FIXTURE_CATALOG: '/var/data/catalog',
    });
  });
});

/**
 * The claim the gate makes, narrowed to the one it checks.
 *
 * It never proved portability — it proved that no input arrived undeclared and
 * that no value of place left in the bytes. The status now says that, and the
 * mode that cannot be portable is a mode rather than a grade.
 */
describe('what the verdict claims', () => {
  test('a portable build reports no undeclared input, with its data listed', async () => {
    const root = await dataRoot('["a"]');
    const snapshot = await pinBuildDataSnapshot({
      id: 'catalog',
      root: path.join(root, 'catalog'),
    });
    const artifactRoot = await tempRoot('devkit-build-data-artifact-');
    await writeFile(path.join(artifactRoot, 'server.js'), 'export default 1;\n');

    const verdict = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot,
      binding: {},
      declaredData: [CATALOG],
      suppliedData: [snapshot],
    });
    expect(verdict).toMatchObject({ status: 'no-undeclared-input' });
    const described = describeBuildInputVerdict(verdict);
    expect(described).toContain('no-undeclared-input');
    expect(described).toContain(`catalog@${snapshot.digest.slice(0, 12)}`);
    /* The narrower claim still names what it does not cover. */
    expect(described).toContain('still unbounded');
  });

  test('build-in-place states its boundary and is never called legacy', async () => {
    const verdict = await assertDeclaredBuildInputs({
      mode: 'build-in-place',
      artifactRoot: absentPath(await tempRoot('build-data-absent-'), 'artifact'),
      binding: {},
    });
    expect(verdict).toMatchObject({ status: 'bound-to-this-node' });
    const described = describeBuildInputVerdict(verdict);
    expect(described).toContain('build-in-place');
    expect(described).not.toContain('legacy');
    expect(BUILD_IN_PLACE_BOUNDARY.join(' ')).not.toContain('legacy');
  });
});

/**
 * A mode is a property of the deployment as much as of the source: one
 * repository is built once and transferred to a machine that only serves, and
 * built in place on the machine that holds the data it renders from.
 */
describe('which mode this deployment is in', () => {
  test('the deployment overrides the project, and absence means the project', () => {
    expect(resolveBuildMode({ buildMode: 'build-in-place' })).toBe('build-in-place');
    expect(
      resolveBuildMode({
        buildMode: 'build-in-place',
        deployment: { buildMode: 'portable-artifact' },
      }),
    ).toBe('portable-artifact');
    expect(resolveBuildMode({ buildMode: 'portable-artifact', deployment: {} })).toBe(
      'portable-artifact',
    );
  });
});

/**
 * Two declarations that would make the pin decorative, refused where they are
 * written rather than discovered by an operator comparing digests later.
 */
describe('a declaration that cannot be kept is refused', () => {
  async function project(overrides: Record<string, unknown>) {
    const fixture = await createReleaseFixture();
    return { fixture, input: { ...fixture.options.project, ...overrides } };
  }

  test('a build-in-place project may not pin data it reads where the data lives', async () => {
    const { input } = await project({ buildData: [CATALOG] });
    expect(() => ReleaseProjectSchema.parse(input)).toThrow(
      /reads its data where the data lives/,
    );
  });

  test('data without the network bound is refused: the live source is still reachable', async () => {
    const { input } = await project({
      buildMode: 'portable-artifact',
      buildData: [CATALOG],
      buildBounds: ['environment'],
    });
    expect(() => ReleaseProjectSchema.parse(input)).toThrow(
      /must also declare the network bound/,
    );
  });

  test('one name cannot be both a data snapshot and a required environment name', async () => {
    const { input } = await project({
      buildMode: 'portable-artifact',
      buildData: [CATALOG],
      buildBounds: ['environment', 'network'],
      environmentNames: { required: ['FIXTURE_CATALOG'], ports: ['FIXTURE_PORT'] },
    });
    expect(() => ReleaseProjectSchema.parse(input)).toThrow(/never both/);
  });
});

/**
 * The end-to-end claim: a declared snapshot makes the artifact reproducible.
 *
 * Two releases of the same source with the same pinned data produce the same
 * rendered bytes and the same identity input; change one byte of the data and
 * both move. That is the whole property pinning buys, and it is asserted on the
 * bytes rather than on the declaration.
 */
/**
 * Whether this node can deny the build a network, decided once.
 *
 * Declaring data *requires* declaring the network bound — with the live
 * source still reachable a pinned digest names bytes the build was free to
 * ignore — and denying the network needs `unshare --user --map-root-user
 * --net`, which an unprivileged user does not always get. So the property
 * this case asserts is only reachable on a node that can hold the bound, and
 * on one that cannot the correct behaviour is the refusal. Both are asserted;
 * neither is skipped, and the suite no longer means something different
 * depending on who ran it.
 */
const deniesNetwork = await createDefaultBuildBoundProbe().networkDenial();

describe('a declared snapshot gives a reproducible artifact', () => {
  async function releaseWith(items: string): Promise<{
    page: string;
    fingerprints: Record<string, string>;
  }> {
    const data = await dataRoot(items);
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      buildDataRoot: data,
      project: {
        ...fixture.options.project,
        buildMode: 'portable-artifact',
        buildBounds: ['environment', 'network'],
        buildData: [CATALOG],
      },
    });
    const prepared = await prepareRelease(options);
    return {
      page: await readFile(
        path.join(createReleaseLayout(options).releaseRoot, 'catalog-page.html'),
        'utf8',
      ),
      fingerprints: prepared.buildInputFingerprints,
    };
  }

  test('the node refuses to build from data nothing declares, by name', async () => {
    const data = await dataRoot('["a"]');
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      buildDataRoot: data,
      project: {
        ...fixture.options.project,
        buildMode: 'portable-artifact',
        buildBounds: ['environment', 'network'],
        /* The node holds a snapshot; this repository asked for none. */
        buildData: [],
      },
    });
    await expect(prepareRelease(options)).rejects.toThrow(
      /build-input-refused: build-data-undeclared.*catalog/s,
    );
  }, 180_000);

  test('the node refuses to build without data the repository declared, by name', async () => {
    const empty = await tempRoot('devkit-build-data-empty-');
    const fixture = await createReleaseFixture();
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      buildDataRoot: empty,
      project: {
        ...fixture.options.project,
        buildMode: 'portable-artifact',
        buildBounds: ['environment', 'network'],
        buildData: [CATALOG],
      },
    });
    await expect(prepareRelease(options)).rejects.toThrow(
      /build-input-refused: build-data-unsupplied.*catalog/s,
    );
  }, 180_000);

  test('same digest, same bytes; different data, different digest', async () => {
    if (!deniesNetwork) {
      await expect(releaseWith('["a","b"]')).rejects.toThrow(
        /build-bound-refused: build-bound-unenforceable: network/,
      );
      return;
    }
    const first = await releaseWith('["a","b"]');
    const second = await releaseWith('["a","b"]');
    const changed = await releaseWith('["a","b","c"]');

    /* The build actually read the snapshot rather than a placeholder. */
    expect(first.page).toBe('["a","b"]');
    expect(second.page).toBe(first.page);
    expect(changed.page).toBe('["a","b","c"]');

    const digest = (values: Record<string, string>) => values['build-data:catalog'];
    expect(digest(second.fingerprints)).toBe(digest(first.fingerprints));
    expect(digest(changed.fingerprints)).not.toBe(digest(first.fingerprints));
    /* And it reaches the release identity through the ordinary input list. */
    expect(digest(first.fingerprints)).toMatch(/^[0-9a-f]{64}$/);
  }, 180_000);
});

/**
 * "The digest covers exactly the bytes the build will read" was the whole claim
 * of this category, and the walk that produced it kept directories and regular
 * files — which silently dropped every symlink.
 *
 * A build follows a symlink without asking. So bytes from outside the snapshot
 * reached the artifact while appearing in no digest, and two runs at one digest
 * could produce different bytes: exactly the state that declaring the data was
 * added to make impossible.
 */
describe('a snapshot refuses what it cannot hash', () => {
  async function dataRoot(): Promise<string> {
    const root = await tempRoot('devkit-build-data-unhashable-');
    return root;
  }

  test('a symlink inside the root is refused by path, not hashed in part', async () => {
    const root = await dataRoot();
    await writeFile(path.join(root, 'catalogue.json'), '{"products":1}\n');
    await symlink(path.join(root, 'catalogue.json'), path.join(root, 'latest.json'));

    await expect(pinBuildDataSnapshot({ id: 'catalog', root })).rejects.toThrow(
      /build-data-unhashable-entry: catalog: latest\.json is a symlink/,
    );
  });

  test('a symlink pointing outside the root is the same refusal', async () => {
    const root = await dataRoot();
    const elsewhere = await dataRoot();
    await writeFile(path.join(elsewhere, 'secret.json'), '{"outside":true}\n');
    await writeFile(path.join(root, 'catalogue.json'), '{"products":1}\n');
    /* The dangerous one: the build reads it, and no digest ever saw it. */
    await symlink(path.join(elsewhere, 'secret.json'), path.join(root, 'linked.json'));

    await expect(pinBuildDataSnapshot({ id: 'catalog', root })).rejects.toThrow(
      /build-data-unhashable-entry: catalog: linked\.json is a symlink/,
    );
  });

  test('a symlink nested a directory deep is found too', async () => {
    const root = await dataRoot();
    await mkdir(path.join(root, 'pages/en'), { recursive: true });
    await writeFile(path.join(root, 'pages/en/index.html'), '<p>ok</p>\n');
    await symlink(path.join(root, 'pages/en'), path.join(root, 'pages/default'));

    await expect(pinBuildDataSnapshot({ id: 'pages', root })).rejects.toThrow(
      /pages\/default is a symlink/,
    );
  });

  test('a snapshot root that is itself a symlink is refused one level up', async () => {
    const real = await dataRoot();
    await writeFile(path.join(real, 'catalogue.json'), '{"products":1}\n');
    const link = path.join(await dataRoot(), 'root-link');
    await symlink(real, link);

    await expect(pinBuildDataSnapshot({ id: 'catalog', root: link })).rejects.toThrow(
      /the snapshot root is a symlink/,
    );
  });

  test('a fifo is refused: there is nothing stable to hash', async () => {
    const root = await dataRoot();
    await writeFile(path.join(root, 'catalogue.json'), '{"products":1}\n');
    const made = runProcessSync(['mkfifo', path.join(root, 'stream')], process.cwd());
    if (made.exitCode !== 0) return;

    await expect(pinBuildDataSnapshot({ id: 'catalog', root })).rejects.toThrow(
      /stream is not a regular file/,
    );
  });

  /* The property the refusals protect: an ordinary root still pins as before. */
  test('an ordinary root gives the same digest it always did', async () => {
    const root = await dataRoot();
    await mkdir(path.join(root, 'pages'), { recursive: true });
    await writeFile(path.join(root, 'pages/index.html'), '<p>ok</p>\n');
    await writeFile(path.join(root, 'catalogue.json'), '{"products":1}\n');

    const first = await pinBuildDataSnapshot({ id: 'catalog', root });
    const second = await pinBuildDataSnapshot({ id: 'catalog', root });
    expect(first.digest).toBe(second.digest);
    expect(first.files).toBe(2);
    expect(first.bytes).toBeGreaterThan(0);
  });
});
