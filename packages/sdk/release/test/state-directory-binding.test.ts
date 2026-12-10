import { describe, expect, test } from 'bun:test';
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  bindReleaseStateDirectories,
  createReleaseLayout,
  ensureReleaseDirectories,
} from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, prepareDeclaredReleaseRoot } from './project-fixture.ts';

async function boundLayout(input: {
  stateDirectories: string[];
  prepare?: (releaseRoot: string) => Promise<void>;
}) {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    /* The engine requires a few of its own; a test adds to them, never replaces. */
    stateDirectories: [
      ...new Set([...fixture.project.stateDirectories, ...input.stateDirectories]),
    ],
  });
  const options = ReleaseOptionsSchema.parse({ ...fixture.options, project });
  const layout = createReleaseLayout(options);
  await ensureReleaseDirectories(layout);
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  await input.prepare?.(layout.releaseRoot);
  return { fixture, layout };
}

/**
 * A declared state directory has to mean the state root from inside a release.
 *
 * A release root is immutable and rotated; an application that resolves `data`
 * against its working directory writes live data into one that is three
 * releases from deletion. Nothing catches it, because the directory it created
 * is an ordinary directory: on the project that found this, a database grew for
 * a day and a half inside a retained release while the orphan of the same name
 * sat untouched in the state root, and every check was green. The read-only
 * systemd sandbox exposed it by accident, months of writes later, as an EROFS
 * crash loop.
 */
describe('declared state directories are bound into the release root', () => {
  test('a relative write from the release lands in the state root and survives it', async () => {
    const { layout } = await boundLayout({ stateDirectories: ['data', 'logs'] });

    await bindReleaseStateDirectories(layout);

    /* Exactly what an application resolving `./data/db` against its cwd does. */
    await writeFile(path.join(layout.releaseRoot, 'data', 'db'), 'live\n');
    expect(await readFile(path.join(layout.stateRoot, 'data', 'db'), 'utf8')).toBe(
      'live\n',
    );

    /* Rotation removes the release. The database is not in it. */
    await rm(layout.releaseRoot, { recursive: true, force: true });
    expect(await readFile(path.join(layout.stateRoot, 'data', 'db'), 'utf8')).toBe(
      'live\n',
    );
  });

  /* Relative, so a runtime root that is moved or mounted elsewhere still works. */
  test('the link is relative to the release root', async () => {
    const { layout } = await boundLayout({ stateDirectories: ['data'] });

    await bindReleaseStateDirectories(layout);

    const target = await readlink(path.join(layout.releaseRoot, 'data'));
    expect(path.isAbsolute(target)).toBeFalse();
    expect(path.resolve(layout.releaseRoot, target)).toBe(
      path.join(layout.stateRoot, 'data'),
    );
  });

  /**
   * Declared directories nest: a managed application declares its log root
   * under one. Binding the child again would point the state root at itself.
   */
  test('a directory already reached through a bound parent is left alone', async () => {
    const { layout } = await boundLayout({
      stateDirectories: ['runtime/app/logs', 'runtime', 'data'],
    });

    await bindReleaseStateDirectories(layout);

    expect(
      (await lstat(path.join(layout.releaseRoot, 'runtime'))).isSymbolicLink(),
    ).toBeTrue();
    const nested = path.join(layout.releaseRoot, 'runtime', 'app', 'logs');
    expect((await lstat(nested)).isSymbolicLink()).toBeFalse();
    await writeFile(path.join(nested, 'out.log'), 'line\n');
    expect(
      await readFile(path.join(layout.stateRoot, 'runtime/app/logs/out.log'), 'utf8'),
    ).toBe('line\n');
  });

  /*
   * A path in the release that cannot be resolved is not a path that is not there: a link that
   * loops answers `ELOOP`, which says the release root is damaged, and must stop the binding
   * with that error rather than be read as "no link yet" and then described as something else.
   */
  test('a link that cannot be resolved stops the binding with its own error', async () => {
    const { layout } = await boundLayout({
      stateDirectories: ['data'],
      prepare: (releaseRoot) => symlink('data', path.join(releaseRoot, 'data')),
    });

    await expect(bindReleaseStateDirectories(layout)).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });

  /* Binding twice is the same as binding once: a retry after a failure is safe. */
  test('binding is idempotent', async () => {
    const { layout } = await boundLayout({ stateDirectories: ['data', 'runtime/logs'] });

    await bindReleaseStateDirectories(layout);
    await bindReleaseStateDirectories(layout);

    expect(
      (await lstat(path.join(layout.releaseRoot, 'data'))).isSymbolicLink(),
    ).toBeTrue();
  });

  /**
   * The one case a link cannot absorb: the declaration says the path is state
   * and the repository ships it as content. Two statements that cannot both
   * hold, refused by name rather than resolved by guessing which one meant it.
   */
  test('content of the same name is refused before activation', async () => {
    const { layout } = await boundLayout({
      stateDirectories: ['data'],
      prepare: async (releaseRoot) => {
        await mkdir(path.join(releaseRoot, 'data'), { recursive: true });
        await writeFile(path.join(releaseRoot, 'data', 'seed.json'), '{}\n');
      },
    });

    await expect(bindReleaseStateDirectories(layout)).rejects.toThrow(
      'Declared state directory data exists in the release as a directory',
    );
  });

  /* A run that died during its database gates left the link at the gates' root. */
  test("a link left at a candidate's gate state is put back on the deployment's state", async () => {
    const { layout } = await boundLayout({ stateDirectories: ['data'] });
    const gateData = path.join(
      layout.runtimeRoot,
      'candidate-state',
      'a'.repeat(40),
      'data',
    );
    await mkdir(gateData, { recursive: true });
    await symlink(gateData, path.join(layout.releaseRoot, 'data'));

    await bindReleaseStateDirectories(layout);

    expect(
      path.resolve(
        layout.releaseRoot,
        await readlink(path.join(layout.releaseRoot, 'data')),
      ),
    ).toBe(path.join(layout.stateRoot, 'data'));
  });

  test('a link pointing somewhere else is refused rather than replaced', async () => {
    const { layout } = await boundLayout({
      stateDirectories: ['data'],
      prepare: async (releaseRoot) => {
        await Bun.$`ln -s /tmp ${path.join(releaseRoot, 'data')}`.quiet();
      },
    });

    await expect(bindReleaseStateDirectories(layout)).rejects.toThrow(
      'links outside the state root',
    );
  });
});
