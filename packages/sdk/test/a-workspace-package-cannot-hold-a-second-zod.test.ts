import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  assertConsumerSdkTopology,
  declaringManifests,
} from '../src/consumer-sdk-topology.ts';

/*
 * Zod is the application's own copy, and the package manager gives each manifest of a workspace the
 * copy its own declaration asks for: a member on another Zod gets a nested second one, and a root
 * that agrees says nothing about it.
 */

const temporary = temporaryRoots();
const SPEC = 'file:.devkit/archives/stitchdevkit.tgz';
const RANGE = '^4.6.7';

async function workspace(members: Record<string, Record<string, unknown>>) {
  const root = await temporary('sdk-workspace-zod-');
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      workspaces: ['packages/*'],
      dependencies: { stitchdevkit: SPEC, zod: '^4.6.8' },
    }),
  );
  for (const [name, manifest] of Object.entries(members)) {
    await mkdir(path.join(root, 'packages', name), { recursive: true });
    await writeFile(
      path.join(root, 'packages', name, 'package.json'),
      JSON.stringify({ name, ...manifest }),
    );
  }
  return root;
}

function updaterCheck(root: string) {
  const file = path.join(root, 'package.json');
  return assertConsumerSdkTopology({
    consumerRoot: root,
    items: [{ name: 'stitchdevkit', packageFile: file, nextSpec: SPEC }],
    packageRoots: new Map([[file, root]]),
    packageContents: {},
    sdkDependencies: { zod: RANGE },
    sdkPeers: { zod: RANGE },
  });
}

test('a workspace package on another Zod is refused before anything is written, naming its manifest', async () => {
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const root = await workspace({ app: { [section]: { zod: '3.25.76' } }, lib: {} });
    const refusal = await updaterCheck(root).then(
      () => null,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(refusal).toContain('devkit-sdk-peer-conflict');
    expect(refusal).toContain(path.join(root, 'packages/app/package.json'));
    expect(refusal).toContain(`${section}["zod"] is 3.25.76`);
    expect(refusal).not.toContain(path.join(root, 'packages/lib/package.json'));
  }
});

test('a package that declares the SDK and a Zod below the range is refused as well as one that declares only Zod', async () => {
  const root = await workspace({
    app: { dependencies: { stitchdevkit: SPEC, zod: '4.5.4' } },
    lib: { devDependencies: { zod: '~4.5' } },
  });
  const refusal = String(await updaterCheck(root).catch((cause: unknown) => cause));
  expect(refusal).toContain(path.join(root, 'packages/app/package.json'));
  expect(refusal).toContain(path.join(root, 'packages/lib/package.json'));
});

test('workspace packages whose Zod is in range, or absent, pass', async () => {
  const root = await workspace({
    app: { dependencies: { stitchdevkit: SPEC, zod: '^4' } },
    lib: { devDependencies: { zod: '4.6.9' } },
    plain: { dependencies: { left_pad: '1.0.0' } },
  });
  await expect(updaterCheck(root)).resolves.toBeUndefined();
});

test('a Zod spec that names no version is refused, since the copy it installs cannot be judged', async () => {
  for (const spec of ['workspace:*', 'catalog:', 'latest', 'npm:zod@4', '*']) {
    const root = await workspace({ app: { dependencies: { zod: spec } } });
    const refusal = String(await updaterCheck(root).catch((cause: unknown) => cause));
    expect({
      spec,
      refused: refusal.includes('devkit-sdk-peer-spec-unreadable'),
    }).toEqual({
      spec,
      refused: true,
    });
    expect(refusal).toContain(path.join(root, 'packages/app/package.json'));
  }
});

test('a manifest whose dependency sections cannot be read is refused by name', async () => {
  const root = await workspace({ app: { dependencies: { zod: 4 } } });
  await expect(updaterCheck(root)).rejects.toThrow(
    `devkit-sdk-manifest-unreadable: ${path.join(root, 'packages/app/package.json')}`,
  );
});

test('a member planned in the update is judged as it will be written', async () => {
  const root = await workspace({ app: { dependencies: { zod: '3.25.76' } } });
  const planned = path.join(root, 'packages/app/package.json');
  const file = path.join(root, 'package.json');
  await expect(
    assertConsumerSdkTopology({
      consumerRoot: root,
      items: [{ name: 'stitchdevkit', packageFile: file, nextSpec: SPEC }],
      packageRoots: new Map([[file, root]]),
      packageContents: {
        [planned]: JSON.stringify({ name: 'app', dependencies: { zod: '^4.6.7' } }),
      },
      sdkDependencies: { zod: RANGE },
      sdkPeers: { zod: RANGE },
    }),
  ).resolves.toBeUndefined();
});

test('the requesters of an installation are the manifests that declare the SDK or Zod, and no others', async () => {
  const root = await workspace({
    sdk: { devDependencies: { stitchdevkit: SPEC } },
    zod: { peerDependencies: { zod: '^4' } },
    plain: { dependencies: { left_pad: '1.0.0' } },
  });
  const found = await declaringManifests({
    boundary: root,
    declaringFiles: [],
    packageContents: {},
    peerNames: ['zod'],
  });
  expect(found.map((manifest) => path.relative(root, manifest.file))).toEqual([
    'package.json',
    'packages/sdk/package.json',
    'packages/zod/package.json',
  ]);
});
