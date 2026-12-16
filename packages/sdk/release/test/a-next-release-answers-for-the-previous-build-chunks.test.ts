import { describe, expect, test } from 'bun:test';
import { rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { createReleaseLayout } from '../src/engine/layout.ts';
import type { ReleaseOptions } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import {
  createNextReleaseBench,
  releaseRootFor,
  withStartedNextServer,
} from './fixtures/next-stable-build-fixture.ts';

/** A client component whose text differs per build, so the page chunk it lands in differs too. */
const counterOf = (label: string) => ({
  relativePath: 'app/counter.jsx',
  content: `'use client';\nimport { useState } from 'react';\nexport default function Counter() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>${label}:{n}</button>; }\n`,
});

/** The serving release, as activation leaves it: `current` names `releases/<sha>`. */
async function serve(options: ReleaseOptions): Promise<void> {
  const layout = createReleaseLayout(options);
  await rm(layout.currentLink, { force: true });
  await symlink(path.join('releases', options.sha), layout.currentLink);
}

/** The `/_next/static` paths a build's home page asks for. */
function staticPathsOf(html: string): Set<string> {
  return new Set(html.match(/\/_next\/static\/[^"'\s<>\\]+\.js/g) ?? []);
}

async function statuses(
  options: ReleaseOptions,
  version: string,
  paths: readonly string[],
): Promise<{ html: string; statuses: Record<string, number> }> {
  return withStartedNextServer(
    {
      releaseRoot: releaseRootFor(options),
      expectedVersion: `home-${version}`,
      marker: version,
    },
    async (base, html) => {
      const answered: Record<string, number> = {};
      for (const one of paths) answered[one] = (await fetch(`${base}${one}`)).status;
      return { html, statuses: answered };
    },
  );
}

describe('a Next.js release answers for the chunks of the build before it', () => {
  test('a chunk only the previous build had answers 200 after the release and 404 after the next one', async () => {
    const bench = await createNextReleaseBench({
      bundler: 'turbopack',
      previousBuildAssets: ['.next/static'],
    });
    const release = async (version: string) => {
      const sha = await bench.commitApp({
        versionTag: version,
        lockContent: 'lock',
        extraFile: counterOf(`clicks-${version}`),
      });
      const options = bench.optionsFor(sha);
      await prepareRelease(options);
      return options;
    };
    const missing = '/_next/static/chunks/never-built-by-any-release.js';

    const first = await release('v1');
    const firstPaths = staticPathsOf((await statuses(first, 'v1', [])).html);
    await serve(first);

    const second = await release('v2');
    const secondPage = await statuses(second, 'v2', []);
    const secondPaths = staticPathsOf(secondPage.html);
    const onlyFirst = [...firstPaths].filter((one) => !secondPaths.has(one));
    const ofSecond = [...secondPaths];
    expect(onlyFirst.length).toBeGreaterThan(0);
    expect(ofSecond.length).toBeGreaterThan(0);
    const afterSecond = await statuses(second, 'v2', [
      ...onlyFirst,
      ...ofSecond,
      missing,
    ]);
    expect(afterSecond.statuses).toEqual(
      Object.fromEntries([
        ...onlyFirst.map((one) => [one, 200]),
        ...ofSecond.map((one) => [one, 200]),
        [missing, 404],
      ]),
    );
    await serve(second);

    const third = await release('v3');
    const thirdPaths = staticPathsOf((await statuses(third, 'v3', [])).html);
    const onlySecond = ofSecond.filter((one) => !thirdPaths.has(one));
    const expiredFirst = onlyFirst.filter((one) => !thirdPaths.has(one));
    expect(onlySecond.length).toBeGreaterThan(0);
    expect(expiredFirst.length).toBeGreaterThan(0);
    const afterThird = await statuses(third, 'v3', [
      ...expiredFirst,
      ...onlySecond,
      ...thirdPaths,
      missing,
    ]);
    expect(afterThird.statuses).toEqual(
      Object.fromEntries([
        ...expiredFirst.map((one) => [one, 404]),
        ...onlySecond.map((one) => [one, 200]),
        ...[...thirdPaths].map((one) => [one, 200]),
        [missing, 404],
      ]),
    );
  });
});
