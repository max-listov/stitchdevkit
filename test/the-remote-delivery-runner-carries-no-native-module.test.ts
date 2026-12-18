import { expect, test } from 'bun:test';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from './fixtures/run-process.ts';

const REPOSITORY = path.resolve(import.meta.dir, '..');

/*
 * The dev-delivery runner is bundled and run on another node, from a directory with no
 * `node_modules`. A native module reached through any import cannot be bundled and cannot be found
 * there: the runner then fails on load with `Cannot find native binding`, which says nothing about
 * the import that brought it. The packer's graph (`pack.ts`, the library preparation, the module
 * specifier reader) reaches the source parser's binding, so the runner must not reach the packer.
 */
test('the remote dev-delivery runner bundles no native module and none of the packer', async () => {
  /* Build in a bounded subprocess so Bun.build never runs inside a test worker under coverage. */
  const probe = `
    const built = await Bun.build({ entrypoints: [process.argv[1]], target: 'bun', metafile: true });
    if (!built.success) throw new Error(built.logs.map((log) => log.message).join(' | '));
    console.log(JSON.stringify(Object.keys(built.metafile?.inputs ?? {})));
  `;
  const inputs = z
    .array(z.string())
    .parse(
      JSON.parse(
        await requireProcess(
          [
            process.execPath,
            '-e',
            probe,
            path.join(REPOSITORY, 'scripts/dev-delivery/remote-cli.ts'),
          ],
          REPOSITORY,
        ),
      ),
    );
  expect(inputs.length).toBeGreaterThan(0);
  expect(
    inputs.filter(
      (input) =>
        /oxc-parser|\.node$/u.test(input) ||
        input.endsWith('scripts/dev-delivery/pack.ts') ||
        input.includes('src/package-library'),
    ),
  ).toEqual([]);
});
