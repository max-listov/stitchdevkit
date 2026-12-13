import { expect, test } from 'bun:test';
import {
  declarationAgreesWithPin,
  sdkDependencyPins,
  sdkPeerRanges,
  specAgreesWithPin,
} from '../src/consumer-dependency-overrides.ts';
import { assertConsumerSdkTopology } from '../src/consumer-sdk-topology.ts';

/*
 * The SDK asks two kinds of thing of a project. A library it installs for itself is pinned to one
 * version, and a library it takes as a peer is the project's own copy, asked for as a range. The same
 * question — does what the project wrote agree? — has one answer for each.
 */

test('an exact pin is agreed to by the same version only, and a newer direct declaration is not a finding', () => {
  expect(specAgreesWithPin('18.0.7', '18.0.7')).toBe(true);
  expect(specAgreesWithPin('18.0.8', '18.0.7')).toBe(false);
  expect(declarationAgreesWithPin('18.0.8', '18.0.7')).toBe(true);
  expect(declarationAgreesWithPin('18.0.6', '18.0.7')).toBe(false);
});

test('a peer range is agreed to by any spec that shares a version with it', () => {
  for (const spec of [
    '^4',
    '^4.6.0',
    '4.6.7',
    '4.6.9',
    '^4.6.8',
    '>=4',
    'latest',
    'catalog:',
  ])
    expect({ spec, agrees: specAgreesWithPin(spec, '^4.6.7') }).toEqual({
      spec,
      agrees: true,
    });
  for (const spec of ['4.5.4', '~4.5', '^3', '^4.5.0 <4.6.0', '3.25.76'])
    expect({ spec, agrees: specAgreesWithPin(spec, '^4.6.7') }).toEqual({
      spec,
      agrees: false,
    });
});

test('a peer the manifest requires is a pin and an optional one is not', () => {
  expect(
    sdkDependencyPins({
      dependencies: { ky: '2.2.0' },
      peerDependencies: { zod: '^4.6.7', '@biomejs/biome': '>=2.6.2' },
      peerDependenciesMeta: { '@biomejs/biome': { optional: true } },
    }),
  ).toEqual({ ky: '2.2.0', zod: '^4.6.7' });
});

test('the peers are their own list, whatever the shape of the version string', () => {
  const manifest = {
    dependencies: { ky: '2.2.0', 'range-looking': '^1.0.0' },
    peerDependencies: { zod: '4.6.7', '@biomejs/biome': '>=2.6.2', react: '*' },
    peerDependenciesMeta: { '@biomejs/biome': { optional: true } },
  };
  expect(sdkPeerRanges(manifest)).toEqual({ zod: '4.6.7', react: '*' });
});

const DEVKIT_SPEC = 'file:.devkit/archives/stitchdevkit.tgz';

async function topology(
  extra: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
  } = {},
) {
  const file = '/project/package.json';
  await assertConsumerSdkTopology({
    consumerRoot: '/project',
    items: [{ name: 'stitchdevkit', packageFile: file, nextSpec: DEVKIT_SPEC }],
    packageRoots: new Map([[file, '/project']]),
    packageContents: {
      [file]: JSON.stringify({
        ...extra,
        dependencies: { ...extra.dependencies, stitchdevkit: DEVKIT_SPEC },
      }),
    },
    sdkDependencies: { zod: '^4.6.7' },
    sdkPeers: { zod: '^4.6.7' },
  });
}

test('a project that declares its Zod below the range the SDK asks for is refused before anything is written', async () => {
  await expect(topology({ devDependencies: { zod: '4.5.4' } })).rejects.toThrow(
    'devkit-sdk-peer-conflict',
  );
  await expect(topology({ overrides: { zod: '4.5.4' } })).rejects.toThrow(
    'devkit-sdk-dependency-override',
  );
});

test('a project whose Zod is in range, or absent, passes', async () => {
  await topology({ dependencies: { zod: '^4' } });
  await topology({});
});
