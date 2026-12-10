import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { startPackageRegistry } from '../../../test/fixtures/package-registry.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  evaluateOutdatedRows,
  parseBunOutdatedStdout,
} from '../src/deps/outdated-check.ts';
import { DEFAULT_NPM_REGISTRY } from '../src/deps/registry-config.ts';
import { chooseByReleaseAge, type ReleaseAgePolicy } from '../src/deps/release-age.ts';
import type {
  RegistryMetadataFetcher,
  RegistryPackageMetadata,
} from '../src/deps/stable-registry.ts';
import { upgradeDependencies } from '../src/deps/upgrade.ts';

/*
 * Under `install.minimumReleaseAge` Bun does not simply take the newest version old enough: a
 * release followed too soon by the next is passed over as unsettled (its stability check). The
 * target `devkit-deps` writes is the one Bun takes, and `bun outdated`'s `*` on a version is the
 * quarantine's mark, not part of the version.
 */

const temp = temporaryRoots();
const DAY = 86_400;

/** Versions by the seconds since their publication; `null` publishes no time for that version. */
type Ages = Readonly<Record<string, number | null>>;

/** Published 10 d, 3 d 1 h, 2 d, 1000 s and 60 s ago: 1.1.0 sits just past a three-day age. */
const CLOSE_TO_THE_CUTOFF: Ages = {
  '1.0.0': 10 * DAY,
  '1.1.0': 3 * DAY + 3_600,
  '1.2.0': 2 * DAY,
  '1.3.0': 1_000,
  '1.4.0': 60,
};

const policy = (
  minimumSeconds: number,
  excludes: readonly string[] = [],
): ReleaseAgePolicy => ({
  minimumSeconds,
  source: 'bunfig.toml (install.minimumReleaseAge)',
  excludes,
});

const newestFirst = (ages: Ages) =>
  Object.keys(ages).sort((left, right) => Bun.semver.order(right, left));

const publishedAt = (ages: Ages, now: number) => (version: string) => {
  const seconds = ages[version];
  return seconds === null || seconds === undefined
    ? undefined
    : new Date(now - seconds * 1_000).toISOString();
};

const devkitChoice = (ages: Ages, age: number, now: number, excludes: string[] = []) => {
  const choice = chooseByReleaseAge({
    policy: policy(age, excludes),
    packageName: 'agep',
    versions: newestFirst(ages),
    publishedAt: publishedAt(ages, now),
    now,
  });
  return choice.kind === 'chosen' ? choice.version : 'none';
};

describe('the version taken under a minimum release age is the one bun install takes', () => {
  const cases: readonly { name: string; ages: Ages; age: number; excludes?: string[] }[] =
    [
      {
        name: 'past the cutoff by 5400 s, 1.0.0 beyond the look-back by 1800 s',
        ages: CLOSE_TO_THE_CUTOFF,
        age: 257_400,
      },
      { name: 'past the cutoff by two hours', ages: CLOSE_TO_THE_CUTOFF, age: 255_600 },
      {
        name: 'past the cutoff by 800 s, 1.0.0 within the look-back',
        ages: CLOSE_TO_THE_CUTOFF,
        age: 262_000,
      },
      {
        name: 'nothing newer held back',
        ages: { '1.0.0': 10 * DAY, '1.1.0': 3 * DAY + 3_600 },
        age: 262_000,
      },
      {
        name: 'an unsettled version with no time',
        ages: { '1.0.0': 10 * DAY, '1.1.0': null, '1.2.0': 2 * DAY },
        age: 262_000,
      },
      {
        name: 'an older version with no time',
        ages: { '1.0.0': null, '1.1.0': 3 * DAY + 3_600, '1.2.0': 2 * DAY },
        age: 262_000,
      },
      {
        name: 'an excluded version is taken at once',
        ages: CLOSE_TO_THE_CUTOFF,
        age: 262_000,
        excludes: ['agep@1.1.0'],
      },
      {
        name: 'two unsettled releases above a settled one',
        ages: { '1.0.0': 9 * DAY, '1.0.1': 3.5 * DAY, '1.0.2': 3.2 * DAY, '1.1.0': DAY },
        age: 3 * DAY,
      },
      {
        name: 'a settled release below a held one',
        ages: { '1.0.0': 10 * DAY, '1.1.0': 5 * DAY, '1.2.0': DAY },
        age: 3 * DAY,
      },
    ];

  test('every case is answered as the bun install running this test answers it, and bun outdated marks it', async () => {
    const answers: string[] = [];
    const disagreements: string[] = [];
    for (const entry of cases) {
      const now = Date.now();
      const registry = await startPackageRegistry({
        upstream: null,
        packages: [
          {
            name: 'agep',
            versions: Object.fromEntries(
              Object.keys(entry.ages).map((version) => {
                const at = publishedAt(entry.ages, now)(version);
                return [version, at === undefined ? {} : { publishedAt: at }];
              }),
            ),
            distTags: { latest: newestFirst(entry.ages)[0] ?? '1.0.0' },
          },
        ],
      });
      try {
        const root = await temp('devkit-deps-stability-');
        await mkdir(path.join(root, 'home'));
        await writeFile(
          path.join(root, 'package.json'),
          JSON.stringify({ name: 'p', private: true, dependencies: { agep: '^1.0.0' } }),
        );
        await writeFile(path.join(root, '.npmrc'), `registry=${registry.url}/\n`);
        await writeFile(
          path.join(root, 'bunfig.toml'),
          `[install]\nminimumReleaseAge = ${entry.age}\nminimumReleaseAgeExcludes = ${JSON.stringify(entry.excludes ?? [])}\n`,
        );
        const environmentWith = {
          HOME: path.join(root, 'home'),
          BUN_INSTALL_CACHE_DIR: path.join(root, 'cache'),
        };
        const install = await runProcess([process.execPath, 'install'], root, {
          environmentWith,
          timeoutMs: 60_000,
        });
        expect(install.exitCode, install.stderr).toBe(0);
        const installed = JSON.parse(
          await readFile(path.join(root, 'node_modules/agep/package.json'), 'utf8'),
        ).version;
        const devkit = devkitChoice(entry.ages, entry.age, now, entry.excludes);
        answers.push(installed);
        if (installed !== devkit)
          disagreements.push(
            `${entry.name}: bun takes ${installed}, devkit-deps ${devkit}`,
          );

        const outdated = await runProcess([process.execPath, 'outdated'], root, {
          environmentWith,
          timeoutMs: 60_000,
        });
        const [row] = parseBunOutdatedStdout(outdated.stdout);
        if (row !== undefined) {
          expect(row.latest, entry.name).toMatch(/^\d+\.\d+\.\d+$/u);
          expect(row.update, entry.name).toMatch(/^\d+\.\d+\.\d+$/u);
          expect(row.latestHeldByReleaseAge, entry.name).toBe(
            outdated.stdout.includes('*'),
          );
        }
      } finally {
        registry.close();
      }
    }
    expect(disagreements).toEqual([]);
    /* The check was engaged and not: an older version was taken in some case, the newest old enough in another. */
    expect(answers).toContain('1.0.0');
    expect(answers).toContain('1.1.0');
  }, 300_000);
});

describe('devkit-deps does not raise a floor to a version bun install passes over', () => {
  const NOW = Date.parse('2026-12-08T12:00:00.000Z');
  const metadata: RegistryPackageMetadata = {
    'dist-tags': { latest: '1.4.0' },
    versions: Object.fromEntries(
      Object.keys(CLOSE_TO_THE_CUTOFF).map((version) => [version, {}]),
    ),
    time: Object.fromEntries(
      Object.keys(CLOSE_TO_THE_CUTOFF).map((version) => [
        version,
        publishedAt(CLOSE_TO_THE_CUTOFF, NOW)(version) ?? '',
      ]),
    ),
  };
  const fetcher: RegistryMetadataFetcher = async () => metadata;
  const plan = async (age: number) => {
    const root = await temp('devkit-deps-stability-plan-');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'p', private: true, dependencies: { agep: '^1.0.0' } }),
    );
    await writeFile(
      path.join(root, 'bunfig.toml'),
      `[install]\nminimumReleaseAge = ${age}\n`,
    );
    await mkdir(path.join(root, 'home'));
    return {
      root,
      plan: await upgradeDependencies({
        cwd: root,
        dryRun: true,
        environment: { HOME: path.join(root, 'home') },
        fetchRegistryMetadata: fetcher,
        now: () => NOW,
      }),
    };
  };

  test('an unsettled release keeps the dependency where bun update keeps it, and says why', async () => {
    const { root, plan: held } = await plan(262_000);
    expect(held.changes).toEqual([]);
    expect(held.held.map((entry) => entry.reason)).toEqual([
      `bun install keeps 1.0.0 under install.minimumReleaseAge 262000 s (${path.join(root, 'bunfig.toml')} (install.minimumReleaseAge)): 1.1.0 was followed by 1.2.0 90000 s later, within its stability window, so it is passed over as unsettled`,
    ]);
  });

  test('a release older than the look-back is taken as bun update takes it', async () => {
    const { plan: moved } = await plan(255_600);
    expect(moved.changes.map((change) => change.to)).toEqual(['^1.1.0']);
  });
});

describe("bun outdated's star is the quarantine's mark, not part of the version", () => {
  test('a quarantined latest at or below the current version is exempted as such, one above it is an update', async () => {
    /* Rows as bun outdated 1.4.5 prints them after an upgrade under a three-day age. */
    const rows = parseBunOutdatedStdout(
      [
        '| Package  | Current | Update  | Latest  |',
        '|----------|---------|---------|---------|',
        '| agep     | 1.1.0   | 1.1.0 * | 1.0.0 * |',
        '| same     | 1.1.0   | 1.1.0 * | 1.1.0 * |',
        '| behind   | 1.0.0   | 1.1.0 * | 1.1.0 * |',
        '| plain    | 1.0.0   | 1.0.0   | 2.0.0   |',
        "Note: The * indicates that version isn't true latest due to minimum release age",
      ].join('\n'),
    );
    expect(
      rows.map((row) => [
        row.packageName,
        row.update,
        row.latest,
        row.latestHeldByReleaseAge,
      ]),
    ).toEqual([
      ['agep', '1.1.0', '1.0.0', true],
      ['same', '1.1.0', '1.1.0', true],
      ['behind', '1.1.0', '1.1.0', true],
      ['plain', '1.0.0', '2.0.0', false],
    ]);
    const versions = (latest: string): RegistryPackageMetadata => ({
      'dist-tags': { latest },
      versions: { '1.0.0': {}, '1.1.0': {}, '2.0.0': {} },
    });
    const evaluated = await evaluateOutdatedRows({
      rows,
      pins: undefined,
      manifests: [],
      metadataCache: new Map([
        ['behind', versions('1.1.0')],
        ['plain', versions('2.0.0')],
      ]),
      fetchRegistryMetadata: async (name) => {
        throw new Error(`unexpected lookup: ${name}`);
      },
      registryFor: () => ({ url: DEFAULT_NPM_REGISTRY, authorization: null }),
    });
    expect(
      evaluated.exempted.map((entry) => [entry.row.packageName, entry.reason]),
    ).toEqual([
      [
        'agep',
        'bun install takes nothing above 1.1.0 under install.minimumReleaseAge: 1.0.0 is the newest version it takes, and newer ones are too fresh',
      ],
      [
        'same',
        'bun install takes nothing above 1.1.0 under install.minimumReleaseAge: 1.1.0 is the newest version it takes, and newer ones are too fresh',
      ],
    ]);
    expect(evaluated.remainingUnpinnedStable.map((row) => row.packageName)).toEqual([
      'behind',
      'plain',
    ]);
  });
});
