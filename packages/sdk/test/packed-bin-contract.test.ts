import { expect, test } from 'bun:test';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { normalizeUpdaterShebang } from '../src/package-updater.ts';
import {
  assertExtractedPackedBins,
  packedBinMember,
} from '../src/packed-bin-contract.ts';

const tempRoot = temporaryRoots();

async function fixture(
  options: {
    source?: string;
    mode?: number;
    missing?: boolean;
    link?: boolean;
    stringBin?: boolean;
  } = {},
) {
  const root = await tempRoot('packed-bin-contract-');
  await mkdir(path.join(root, 'package/src'), { recursive: true });
  await writeFile(
    path.join(root, 'package/package.json'),
    JSON.stringify({
      name: 'stitchdevkit',
      version: '1.2.3',
      bin: options.stringBin ? './src/cli.js' : { doctor: './src/cli.js' },
    }),
  );
  const target = path.join(root, 'package/src/cli.js');
  if (!options.missing) {
    await writeFile(
      target,
      options.source ?? '#!/usr/bin/env bun\nconsole.log("fixture CLI");\n',
    );
    await chmod(target, options.mode ?? 0o755);
  }
  if (options.link) {
    await rm(target);
    await symlink('other.js', target);
  }
  const archivePath = path.join(root, 'fixture.tgz');
  await requireProcess(['tar', '-czf', archivePath, 'package'], root);
  return {
    archivePath,
    name: 'stitchdevkit',
    bin: options.stringBin ? './src/cli.js' : { doctor: './src/cli.js' },
  };
}

test('bin members cannot escape the package or name an ambiguous archive entry', () => {
  expect(packedBinMember('./src/cli.js')).toBe('package/src/cli.js');
  for (const target of [
    '',
    '../outside',
    '/outside',
    'src/../cli',
    'src//cli',
    'src\\cli',
    'src/cli\nother',
  ])
    expect(() => packedBinMember(target)).toThrow('Invalid packed bin target');
});

async function extractedFixture(options: Parameters<typeof fixture>[0] = {}) {
  const packed = await fixture(options);
  const member = 'package/src/cli.js';
  const listing = await requireProcess(
    ['tar', '-tvzf', packed.archivePath, member],
    path.dirname(packed.archivePath),
  );
  return {
    ...packed,
    packageRoot: path.join(path.dirname(packed.archivePath), 'package'),
    memberModes: new Map([[member, listing.slice(0, 10)]]),
  };
}

test('frozen archive bin checks accept executable declared bins in map and string form', async () => {
  for (const stringBin of [false, true]) {
    await expect(
      assertExtractedPackedBins(await extractedFixture({ stringBin })),
    ).resolves.toBeUndefined();
    await expect(
      assertExtractedPackedBins(
        await extractedFixture({
          stringBin,
          source: '#!/usr/bin/env -S bun --no-env-file\nconsole.log("fixture CLI");\n',
        }),
      ),
    ).resolves.toBeUndefined();
  }
});

test('frozen archive bin checks preserve archived permissions under a restrictive extraction umask', async () => {
  const input = await extractedFixture();
  await chmod(path.join(input.packageRoot, 'src/cli.js'), 0o700);
  await expect(assertExtractedPackedBins(input)).resolves.toBeUndefined();
});

test('frozen archive bin checks refuse the same interpreter and archive permission defects', async () => {
  for (const source of [
    '\n#!/usr/bin/env bun\n',
    '\uFEFF#!/usr/bin/env bun\n',
    '#!/usr/bin/env bun\r\n',
    '#!/usr/bin/env node\n',
    '#!/usr/bin/env bun --no-env-file\n',
    '#!/usr/bin/env -S bun --no-env-file\r\n',
    '\uFEFF#!/usr/bin/env -S bun --no-env-file\n',
    '#!/usr/bin/env -S node --no-env-file\n',
  ])
    await expect(
      assertExtractedPackedBins(await extractedFixture({ source })),
    ).rejects.toThrow('has no Bun shebang');
  for (const mode of [0o644, 0o744, 0o711])
    await expect(
      assertExtractedPackedBins(await extractedFixture({ mode })),
    ).rejects.toThrow('executable regular file');
  const input = await extractedFixture();
  await writeFile(
    path.join(input.packageRoot, 'src/cli.js'),
    Buffer.from([0x23, 0x21, 0xff]),
  );
  await expect(assertExtractedPackedBins(input)).rejects.toThrow();
});

test('frozen archive bin checks require a listed regular target and bounded bytes', async () => {
  const input = await extractedFixture();
  await expect(
    assertExtractedPackedBins({ ...input, memberModes: new Map() }),
  ).rejects.toThrow('executable regular file');
  await writeFile(
    path.join(input.packageRoot, 'src/cli.js'),
    Buffer.alloc(4 * 1024 * 1024 + 1),
  );
  await expect(assertExtractedPackedBins(input)).rejects.toThrow(
    'Bounded origin file is invalid',
  );
  await rm(path.join(input.packageRoot, 'src/cli.js'));
  await expect(assertExtractedPackedBins(input)).rejects.toThrow('ENOENT');
  await symlink('other.js', path.join(input.packageRoot, 'src/cli.js'));
  await expect(assertExtractedPackedBins(input)).rejects.toThrow(
    'executable regular file',
  );
  await expect(
    assertExtractedPackedBins({ ...input, bin: '../outside' }),
  ).rejects.toThrow('Invalid packed bin target');
});

test('normalizeUpdaterShebang enforces the non-autoloading Bun shebang', () => {
  expect(normalizeUpdaterShebang('#!/usr/bin/env bun\nconsole.log(1);\n')).toBe(
    '#!/usr/bin/env -S bun --no-env-file\nconsole.log(1);\n',
  );
  expect(normalizeUpdaterShebang('console.log(2);\n')).toBe(
    '#!/usr/bin/env -S bun --no-env-file\nconsole.log(2);\n',
  );
});
