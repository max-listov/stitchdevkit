import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const SRC = path.resolve(import.meta.dir, '../src');
const tempRoot = temporaryRoots();

/**
 * Bundle one entry for a browser and say what happened.
 *
 * A subprocess rather than `Bun.build`, because a build inside a test worker
 * corrupts its own module reads under coverage — the rule this repository already
 * carries. And a build rather than a reading of import statements: the question
 * is what a bundler resolves transitively, and every reading of the imports by
 * eye had said the border was fine.
 */
async function bundleForBrowser(
  entry: string,
): Promise<{ code: number; stderr: string; output: string }> {
  const root = await tempRoot('browser-bundle-');
  const out = path.join(root, 'bundle.js');
  const { exitCode: code, stderr } = await runProcess(
    ['bun', 'build', '--target=browser', '--outfile', out, entry],
    path.resolve(devkitPackageRoot, '../..'),
  );
  return {
    code,
    stderr,
    output: code === 0 ? await readFile(out, 'utf8') : '',
  };
}

async function entry(body: string): Promise<string> {
  const root = await tempRoot('browser-entry-');
  const file = path.join(root, 'entry.ts');
  await writeFile(file, body);
  return file;
}

describe('a schema a browser can import', () => {
  test('the declaration schema bundles for a browser, with no Node module in it', async () => {
    /*
     * The consumer's case exactly: the `domain` and `source` blocks travel into a
     * package built for the browser, and importing them used to drag
     * `node:child_process` and `node:fs` along — so the blocks were carried as
     * unchecked JSON with a type taken by `import type`, a validated contract on
     * one side of the border and prose on the other.
     */
    const built = await bundleForBrowser(
      await entry(`import {
  DeclaredClientSchema,
  DeclaredDomainSchema,
  DeclaredFinanceSchema,
  DeclaredOrderSourceSchema,
  PairedRepoSchema,
  PairedSourceSchema,
} from '${SRC}/passport-declared-schema';
import { PassportCatalogSchema, PassportSchema } from '${SRC}/passport-schema';
import { DeclaredChannelsSchema, DeclaredOfferSchema } from '${SRC}/passport-offer';
import { TaskCategorySchema } from '${SRC}/task-category';

export const parsed = PassportSchema.safeParse({
  schemaVersion: 1,
  identity: { repositoryId: 'example/example', policy: 'public-source' },
  rules: {
    strictSignals: {
      externalReaders: ['src/external'],
      collectors: ['src/collectors'],
    },
  },
  pairedRepos: [
    {
      repositoryId: 'example/example-cli',
      relation: 'product-companion',
      policy: 'public-source',
    },
  ],
});
export const catalogParsed = PassportCatalogSchema.safeParse({
  schemaVersion: 1,
  identity: { repositoryId: 'example/example', policy: 'public-source' },
  pairedRepos: [
    { repositoryId: 'example/example-stand', relation: 'acceptance-stand' },
  ],
});
export const schemas = [
  DeclaredClientSchema,
  DeclaredDomainSchema,
  DeclaredFinanceSchema,
  DeclaredOrderSourceSchema,
  PairedRepoSchema,
  PairedSourceSchema,
  PassportCatalogSchema,
  DeclaredChannelsSchema,
  DeclaredOfferSchema,
  TaskCategorySchema,
];
`),
    );
    expect(built.stderr).not.toContain('Could not resolve');
    expect(built.code).toBe(0);
    /* Not one Node builtin reaches the bundle, by name. */
    for (const builtin of ['node:fs', 'node:child_process', 'node:path', 'node:os'])
      expect(built.output).not.toContain(builtin);
  });

  test('the module that reads a declaration exposes Node to the browser bundler', async () => {
    /*
     * A Node builtin either remains in the output or the browser polyfill refuses
     * its native exports. Both prove the border; an unrelated build failure does
     * not. StitchKit 0.109's filesystem chunk includes node:net native exports.
     */
    const built = await bundleForBrowser(
      await entry(`export { readPassport } from '${SRC}/passport';\n`),
    );
    if (built.code === 0) {
      expect(built.output).toContain('node:');
    } else {
      expect(built.code).toBe(1);
      expect(built.stderr).toContain('Browser polyfill for module "node:net"');
      expect(built.stderr).toMatch(/matching export named "(?:Socket|connect)"/);
    }
  });
});
