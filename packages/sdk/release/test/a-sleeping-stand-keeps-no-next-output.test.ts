import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { applyDevStandNextCacheRetention } from '../src/node/dev-stands/next-cache-apply.ts';
import {
  type DevStandNextCacheProbes,
  planDevStandNextCacheRetention,
} from '../src/node/dev-stands/next-cache-retention.ts';
import { DEV_STAND_NEXT_CACHE_REMOVING_PREFIX } from '../src/node/dev-stands/next-cache-schema.ts';
import { discoverNextCacheTargets } from '../src/node/dev-stands/next-output-discovery.ts';
import {
  ageTree,
  fakeSystemctl,
  IDLE_PROCESSES,
  makeFixtureNode,
  makeUnitFile,
  NO_PAUSED_UNITS,
} from './fixtures/next-cache-node.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const NOW = Date.UTC(2026, 11, 30, 12);
const NEXT_DEV = '/usr/local/bin/bun node_modules/.bin/next dev -p 3060';

async function write(root: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), file);
  }
}

const devOutput = (directory: string) => [
  `${directory}/dev/build-manifest.json`,
  `${directory}/dev/prerender-manifest.json`,
  `${directory}/dev/cache/chunk.bin`,
];
const build = (directory: string) => [
  `${directory}/BUILD_ID`,
  `${directory}/build-manifest.json`,
  `${directory}/cache/chunk.bin`,
];

/** A node with one stand of one frontend role, all its files two days old. */
async function standOf(input: {
  files: readonly string[];
  command?: string;
  running?: boolean;
}) {
  const node = await makeFixtureNode('sleeping-next-');
  const root = path.join(node.base, 'shop');
  const web = path.join(root, 'packages/web');
  await write(root, ['package.json', 'packages/web/next.config.ts', ...input.files]);
  await ageTree(root, 48 * 3_600_000, NOW);
  await writeFile(
    path.join(node.unitDir, 'shop-web-dev.service'),
    makeUnitFile({
      standId: 'shop',
      roleId: 'web',
      root,
      workingDirectory: web,
      command: input.command ?? NEXT_DEV,
    }),
  );
  const probes: DevStandNextCacheProbes = {
    profileFile: node.profileFile,
    stateRoot: node.stateRoot,
    systemdUnitDir: node.unitDir,
    roleOptions: fakeSystemctl({
      'shop-web-dev.service': input.running
        ? { activeState: 'active', mainPid: 4242 }
        : { activeState: 'inactive' },
    }),
    now: () => NOW,
    processPaths: IDLE_PROCESSES,
    pausedUnits: NO_PAUSED_UNITS,
  };
  const has = (file: string) => Bun.file(path.join(root, file)).exists();
  return { root, probes, has };
}

/** What the plan says of each directory, in one word: its verdict, or the reason it stays. */
async function planned(probes: DevStandNextCacheProbes) {
  const plan = await planDevStandNextCacheRetention(probes);
  return {
    plan,
    said: Object.fromEntries(
      plan.entries.map((entry) => [entry.relativePath, entry.reason ?? entry.verdict]),
    ),
  };
}

describe('a sleeping stand keeps no Next.js output', () => {
  test('finds the development cache under any distDir and leaves a plain dist alone', async () => {
    const stand = await standOf({
      files: [
        ...devOutput('packages/web/.next-dev'),
        ...devOutput('packages/web/dist'),
        'packages/web/dist/site.html',
        'packages/api/dist/dev/index.js',
        'packages/api/dist/index.js',
        'packages/web/public/dev/build-manifest.json',
      ],
    });
    const { plan, said } = await planned(stand.probes);
    expect(said).toEqual({
      'packages/web/.next-dev/dev': 'expired',
      'packages/web/dist/dev': 'expired',
    });

    const receipt = await applyDevStandNextCacheRetention(plan, stand.probes);
    expect(receipt.entries.map((entry) => entry.outcome)).toEqual(['removed', 'removed']);
    expect(await stand.has('packages/web/.next-dev/dev/build-manifest.json')).toBe(false);
    expect(await stand.has('packages/web/dist/dev/build-manifest.json')).toBe(false);
    expect(await stand.has('packages/web/dist/site.html')).toBe(true);
    expect(await stand.has('packages/api/dist/dev/index.js')).toBe(true);
    expect(await stand.has('packages/web/public/dev/build-manifest.json')).toBe(true);
  });

  test('takes a build in a package with all it holds, and an output deeper in the application', async () => {
    const stand = await standOf({
      files: [
        ...build('packages/web/.next'),
        ...devOutput('packages/web/.next'),
        ...build('packages/web/build/site'),
      ],
    });
    await writeFile(
      path.join(stand.root, 'packages/web/next-env.d.ts'),
      'import "./build/site/dev/types/routes.d.ts";\n',
    );
    const { plan, said } = await planned(stand.probes);
    expect(said).toEqual({
      'packages/web/.next': 'expired',
      'packages/web/build/site': 'expired',
    });
    const receipt = await applyDevStandNextCacheRetention(plan, stand.probes);
    expect(receipt.entries.map((entry) => entry.outcome)).toEqual(['removed', 'removed']);
    expect(await discoverNextCacheTargets(stand.root)).toEqual([]);
    expect(await stand.has('packages/web/next.config.ts')).toBe(true);
  });

  test('keeps the build of a stand that is not asleep, and says so', async () => {
    const running = await standOf({
      files: [...build('packages/web/.next'), ...devOutput('packages/web/dist')],
      running: true,
    });
    const first = await planned(running.probes);
    expect(first.said).toEqual({
      'packages/web/.next': 'stand-running',
      'packages/web/dist/dev': 'stand-running',
    });
    await applyDevStandNextCacheRetention(first.plan, running.probes);
    expect(await running.has('packages/web/.next/BUILD_ID')).toBe(true);
    expect(await running.has('packages/web/dist/dev/build-manifest.json')).toBe(true);

    const twice = await standOf({
      files: [...build('packages/web/.next'), ...devOutput('packages/web/.next')],
      running: true,
    });
    const [whole, inside] = (await planned(twice.probes)).plan.entries;
    expect(whole?.relativePath).toBe('packages/web/.next');
    expect(inside?.relativePath).toBe('packages/web/.next/dev');
    /* Three files and the directories around them on each side: the outer one does not hold the inner. */
    expect(whole?.bytes).toBeLessThan((inside?.bytes ?? 0) * 2);

    const installed = await standOf({
      files: [...build('packages/web/.next'), 'node_modules/next/package.json'],
    });
    expect((await planned(installed.probes)).said).toEqual({
      'packages/web/.next': 'stand-awake',
    });
  });

  test('keeps a build its role serves with nothing to make it again', async () => {
    const stand = await standOf({
      files: build('packages/web/.next'),
      command: '/usr/local/bin/bun node_modules/.bin/next start -p 3060',
    });
    expect((await planned(stand.probes)).said).toEqual({
      'packages/web/.next': 'needed-to-start',
    });
  });

  test('takes the build of a checkout without roles where the policy names .next', async () => {
    const node = await makeFixtureNode('sleeping-checkout-');
    const root = path.join(node.base, 'projects/site');
    await write(root, [
      '.git/HEAD',
      'package.json',
      'packages/web/next.config.mjs',
      ...build('packages/web/.next'),
    ]);
    await ageTree(root, 48 * 3_600_000, NOW);
    const said = async (recoverablePaths: string[]) => {
      await writeNodeSettings(node.policyDir, {
        'stand-parking': {
          checkouts: { roots: [path.join(node.base, 'projects')], recoverablePaths },
        },
      });
      return planned({
        profileFile: node.profileFile,
        stateRoot: node.stateRoot,
        systemdUnitDir: node.unitDir,
        now: () => NOW,
        processPaths: IDLE_PROCESSES,
        pausedUnits: NO_PAUSED_UNITS,
      });
    };
    expect((await said(['node_modules'])).said).toEqual({
      'packages/web/.next': 'needed-to-start',
    });
    expect((await said(['node_modules', '.next'])).said).toEqual({
      'packages/web/.next': 'expired',
    });
  });

  test('refuses a build whose stand was installed again after the plan', async () => {
    const stand = await standOf({ files: build('packages/web/.next') });
    const { plan } = await planned(stand.probes);
    await write(stand.root, ['node_modules/next/package.json']);
    const receipt = await applyDevStandNextCacheRetention(plan, stand.probes);
    expect(receipt.entries[0]).toMatchObject({
      outcome: 'refused',
      reason: 'stand-awake',
      bytes: 0,
    });
    expect(await stand.has('packages/web/.next/BUILD_ID')).toBe(true);
  });

  test('removes a build whose removal was interrupted', async () => {
    const leftover = `packages/web/${DEV_STAND_NEXT_CACHE_REMOVING_PREFIX}old`;
    const stand = await standOf({ files: [`${leftover}/BUILD_ID`] });
    const { plan, said } = await planned(stand.probes);
    expect(said).toEqual({ [leftover]: 'expired' });
    const receipt = await applyDevStandNextCacheRetention(plan, stand.probes);
    expect(receipt.entries[0]?.outcome).toBe('removed');
    expect(await stand.has(`${leftover}/BUILD_ID`)).toBe(false);
  });
});
