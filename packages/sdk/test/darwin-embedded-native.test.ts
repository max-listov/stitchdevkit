import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

const ENTRY = path.join(import.meta.dir, 'fixtures/observe-process-entry.ts');
const ADDON_DIRECTORY = path.resolve(
  Bun.resolveSync('stitchkit/package.json', import.meta.dir),
  '../native',
);

async function compileFor(architecture: 'arm64' | 'x64', packaged: boolean) {
  const scratch = await tempRoot('darwin-embedded-');
  const outfile = path.join(scratch, 'executable');
  await requireProcess(
    [
      process.execPath,
      '--no-install',
      path.join(import.meta.dir, 'fixtures/darwin-embedded-build.ts'),
      ENTRY,
      architecture,
      outfile,
      packaged ? 'packaged' : 'unpackaged',
    ],
    scratch,
  );
  return await readFile(outfile);
}

/**
 * A compiled executable reads process identity through the Darwin addon. Without the
 * packaging plugin it carries none and every owner record fails on a Mac.
 */
const ARCHITECTURES: Array<'arm64' | 'x64'> = ['arm64', 'x64'];

test.each(ARCHITECTURES)(
  'a compiled %s executable embeds its own Darwin addon only through the packaging plugin',
  async (architecture) => {
    const addon = await readFile(
      path.join(ADDON_DIRECTORY, `darwin-${architecture}.node`),
    );
    const packaged = await compileFor(architecture, true);
    expect(packaged.includes(addon)).toBeTrue();
    expect((await compileFor(architecture, false)).includes(addon)).toBeFalse();
  },
  60_000,
);
