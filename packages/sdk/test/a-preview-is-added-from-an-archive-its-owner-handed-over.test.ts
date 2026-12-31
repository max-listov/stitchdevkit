import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { inspectPackagePreviews } from '../src/package-preview.ts';
import { runPackagePreviewCli } from '../src/package-preview-cli.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';

/*
 * A package whose tree lives on another machine reaches the consumer as the archive its owner
 * built, and so does one whose published archive a script of its repository assembles: neither has
 * a checkout here to pack. `devkit preview add` takes that archive, checked against the SHA-256 its
 * owner named, and commits it like a packed tree. The consumer here declares both packages through
 * its workspace catalog (`"catalog:"`), installed for real by Bun, offline: every archive is local.
 */

const tempRoot = temporaryRoots();
const KIT = '@sample/kit';
const CLIENT = '@sample/client';

async function requireRun(argv: [string, ...string[]], cwd: string): Promise<string> {
  const outcome = await runProcess(argv, cwd, { timeoutMs: 120_000 });
  if (outcome.exitCode !== 0)
    throw new Error(`${argv.join(' ')} exited ${outcome.exitCode}\n${outcome.stderr}`);
  return outcome.stdout;
}

/** The archive `bun pm pack` makes of a package `name` at `version` that exports its version. */
async function packed(name: string, version: string, into: string): Promise<string> {
  const tree = await tempRoot('preview-archive-package-');
  await writeFile(
    path.join(tree, 'package.json'),
    JSON.stringify({ name, version, main: 'index.js' }),
  );
  await writeFile(path.join(tree, 'index.js'), `module.exports = '${version}';\n`);
  const before = new Set(await readdir(into));
  await requireRun(['bun', 'pm', 'pack', '--destination', into, '--quiet'], tree);
  const made = (await readdir(into)).filter((entry) => !before.has(entry));
  if (made.length !== 1 || made[0] === undefined)
    throw new Error(`bun pm pack made ${made.length} archives`);
  return path.join(into, made[0]);
}

/** A workspace consumer whose member takes both packages from the root catalog, installed. */
async function consumer() {
  const root = await tempRoot('preview-archive-consumer-');
  const archives = path.join(root, 'published');
  await mkdir(archives);
  const kit = await packed(KIT, '1.0.0', archives);
  const client = await packed(CLIENT, '1.0.0', archives);
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-consumer',
        private: true,
        workspaces: {
          packages: ['packages/*'],
          catalog: {
            [KIT]: `file:./published/${path.basename(kit)}`,
            [CLIENT]: `file:./published/${path.basename(client)}`,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  const member = path.join(root, 'packages/api/package.json');
  await mkdir(path.dirname(member), { recursive: true });
  await writeFile(
    member,
    `${JSON.stringify({ name: '@sample/api', dependencies: { [KIT]: 'catalog:', [CLIENT]: 'catalog:' } }, null, 2)}\n`,
  );
  await writeFile(
    path.join(root, 'packages/api/versions.js'),
    `console.log(require('${KIT}'), require('${CLIENT}'));\n`,
  );
  await requireRun(['bun', 'install', '--no-progress'], root);
  return { root, member };
}

const versions = async (root: string) =>
  (await requireRun(['bun', 'packages/api/versions.js'], root)).trim();

/** Every file of the consumer outside node_modules, with its bytes: what a refusal must leave as it was. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (file.split(path.sep).includes('node_modules')) continue;
    files.set(file, entry.isFile() ? sha256Hex(await readFile(file)) : 'directory');
  }
  return files;
}

async function cli(argv: string[]): Promise<{ code: number | string; lines: string[] }> {
  const lines: string[] = [];
  const code = await runPackagePreviewCli(argv, {
    stdout: (line) => lines.push(line),
  }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
  return { code, lines };
}

describe('a preview added from an archive its owner handed over', () => {
  test('two archives through the catalog are committed, read back intact, and retired to "catalog:"', async () => {
    const { root, member } = await consumer();
    const handed = await tempRoot('preview-archive-handed-');
    const kit = await packed(KIT, '1.1.0', handed);
    const client = await packed(CLIENT, '1.1.0', handed);
    expect(await versions(root)).toBe('1.0.0 1.0.0');

    for (const archive of [kit, client]) {
      const sha256 = sha256Hex(await readFile(archive));
      const added = await cli(['add', archive, root, '--sha256', sha256, '--confirm']);
      expect(added.code).toBe(0);
      expect(added.lines.join('\n')).toContain(`(archive ${sha256.slice(0, 12)})`);
    }
    expect(await versions(root)).toBe('1.1.0 1.1.0');
    const states = await inspectPackagePreviews(root);
    expect(states.map((state) => state.status)).toEqual(['intact', 'intact']);
    for (const state of states)
      if (state.status === 'intact')
        expect(state.receipt.source).toEqual({ kind: 'archive' });
    const listed = await cli([root, '--json']);
    expect(listed.code).toBe(0);

    for (const name of [KIT, CLIENT])
      expect(
        (await retirePackagePreview({ consumerRoot: root, name, confirm: true })).status,
      ).toBe('retired');
    expect(JSON.parse(await readFile(member, 'utf8')).dependencies).toEqual({
      [KIT]: 'catalog:',
      [CLIENT]: 'catalog:',
    });
    expect(await inspectPackagePreviews(root)).toEqual([]);
    expect(await versions(root)).toBe('1.0.0 1.0.0');
  }, 240_000);

  test('a shell that closes new files to others leaves the installed package and the cache open', async () => {
    const { root, member } = await consumer();
    const kit = await packed(KIT, '1.1.0', await tempRoot('preview-archive-handed-'));
    const cache = path.join(await tempRoot('preview-archive-cache-'), 'cache');
    const cliFile = path.resolve(import.meta.dir, '../release/src/devkit-cli.ts');
    const sha256 = sha256Hex(await readFile(kit));
    const added = await runProcess(
      [
        'sh',
        '-c',
        'umask 077 && exec bun "$@"',
        'sh',
        ...[cliFile, 'preview', 'add', kit, root, '--sha256', sha256, '--confirm'],
      ],
      root,
      { timeoutMs: 120_000, environmentWith: { BUN_INSTALL_CACHE_DIR: cache } },
    );
    expect(added).toMatchObject({ exitCode: 0 });
    const written = (await readdir(cache, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name === 'index.js')
      .map((entry) => path.join(entry.parentPath, entry.name));
    expect(written).not.toEqual([]);
    const installed = path.join(path.dirname(member), 'node_modules', KIT, 'index.js');
    for (const file of [installed, ...written])
      expect((await stat(file)).mode & 0o777).toBe(0o644);
  }, 240_000);

  test('an archive whose SHA-256 is not the one named, or that is no package archive, is refused before the consumer changes', async () => {
    const { root } = await consumer();
    const handed = await tempRoot('preview-archive-handed-');
    const kit = await packed(KIT, '1.1.0', handed);
    const broken = path.join(handed, 'broken.tgz');
    await writeFile(broken, 'not an archive');
    const before = await snapshot(root);

    const mismatch = await cli([
      'add',
      kit,
      root,
      '--sha256',
      'f'.repeat(64),
      '--confirm',
    ]);
    expect(String(mismatch.code)).toContain(
      `package-preview-archive-mismatch: ${kit} has SHA-256 ${sha256Hex(await readFile(kit))}, not the ${'f'.repeat(64)} its owner named`,
    );
    const unreadable = await cli(['add', broken, root, '--confirm']);
    expect(String(unreadable.code)).toContain(
      `package-preview-archive-unreadable: ${broken} is not a package archive`,
    );
    expect(await snapshot(root)).toEqual(before);
    expect(await versions(root)).toBe('1.0.0 1.0.0');
  }, 240_000);
});
