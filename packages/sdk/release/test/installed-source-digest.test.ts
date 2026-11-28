import { expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sourceDigest } from './fixtures/source-digest.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

async function installedDigest(
  changed: string | null = null,
  transient = false,
  baseAlias = false,
) {
  const root = await tempRoot('installed-source-digest-');
  const files = {
    'package.json': '{"private":true,"dependencies":{"stitchdevkit":"file:devkit.tgz"}}',
    'bun.lock': '{"lockfileVersion":1}',
    'node_modules/stitchdevkit/package.json': JSON.stringify({
      name: 'stitchdevkit',
      version: '1.0.0',
      files: ['src', 'release/src', 'release/vendor', 'quality/src'],
    }),
    'node_modules/stitchdevkit/release/src/index.ts': 'export const release = 1;',
    'node_modules/stitchdevkit/release/vendor/client/index.js':
      'export const client = 1;',
    'node_modules/stitchdevkit/src/index.ts': 'export const distribution = 1;',
    'node_modules/stitchdevkit/quality/src/index.ts': 'export const quality = 1;',
    'node_modules/zod/index.js': 'export const peer = 1;',
    'node_modules/stitchdevkit/node_modules/zod/index.js': 'export const owned = 1;',
  };
  if (transient) {
    const scratch = path.join(
      root,
      'node_modules/stitchdevkit/quality/.quality-fixture-test',
    );
    await mkdir(scratch, { recursive: true });
    await writeFile(path.join(scratch, 'fixture.tsx'), 'export const temporary = true;');
  }
  for (const [file, bytes] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    let content = bytes;
    if (file === changed)
      content =
        file.endsWith('package.json') || file === 'bun.lock'
          ? JSON.stringify({ ...JSON.parse(bytes), version: '2.0.0' })
          : `${bytes}\n// different packed input\n`;
    await writeFile(target, content);
  }
  let consumer = root;
  if (baseAlias) {
    const aliasRoot = await tempRoot('installed-source-digest-alias-');
    consumer = path.join(aliasRoot, 'consumer');
    await symlink(root, consumer, 'dir');
  }
  return sourceDigest(path.join(consumer, 'node_modules/stitchdevkit/release/src'));
}

test('installed bundle cache identity includes all packed modules, vendor, dependencies and install inputs', async () => {
  const baseline = await installedDigest();
  expect(await installedDigest()).toBe(baseline);
  for (const changed of [
    'node_modules/stitchdevkit/release/src/index.ts',
    'node_modules/stitchdevkit/release/vendor/client/index.js',
    'node_modules/stitchdevkit/src/index.ts',
    'node_modules/stitchdevkit/quality/src/index.ts',
    'node_modules/stitchdevkit/package.json',
    'node_modules/zod/index.js',
    'node_modules/stitchdevkit/node_modules/zod/index.js',
    'bun.lock',
    'package.json',
  ])
    expect(await installedDigest(changed)).not.toBe(baseline);
});

test('installed dependency scanning never reintroduces the SDK temporary siblings', async () => {
  expect(await installedDigest(null, true)).toBe(await installedDigest());
});

test('an aliased consumer base still excludes SDK scratch while retaining owned dependencies', async () => {
  const baseline = await installedDigest(null, false, true);
  expect(await installedDigest(null, true, true)).toBe(baseline);
  expect(await installedDigest()).toBe(baseline);
  expect(
    await installedDigest(
      'node_modules/stitchdevkit/node_modules/zod/index.js',
      false,
      true,
    ),
  ).not.toBe(baseline);
});
