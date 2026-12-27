import { beforeAll, describe, expect, test } from 'bun:test';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { trackedFiles } from '../packages/sdk/src/accountability/digests.ts';
import { bindInstalledTestImports } from '../scripts/installed-test-imports.ts';
import {
  adaptLaneFile,
  CORE_LANE_TESTS,
  CORE_SUBSTITUTIONS,
  CORE_TESTS_DIRECTORY,
  INSTALLED_TIMINGS_FILE,
  type InstalledLayout,
  installLaneTests,
  laneTestArguments,
  RELEASE_LANE_TESTS,
  replaceFound,
  SHARED_TEST_SUPPORT_DIRECTORY,
  SHARED_TEST_SUPPORT_FILES,
} from '../scripts/runtime-generation-lane.ts';
import { git } from './fixtures/git.ts';
import { packSdkArtifact } from './fixtures/pack-sdk-artifact.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const source = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();
const fileRoots = temporaryRoots({ lifetime: 'file' });

const layout: InstalledLayout = {
  consumer: '/consumer',
  installedDevkit: '/consumer/node_modules/stitchdevkit',
  installedRelease: '/consumer/node_modules/stitchdevkit/release',
  updaterEntry: 'src/update-cli.ts',
};

const installedSourceRoots = (installed: InstalledLayout) => [
  {
    source: path.join(source, 'packages/sdk/src'),
    installed: path.join(installed.installedDevkit, 'src'),
  },
  {
    source: path.join(source, 'packages/sdk/release/src'),
    installed: path.join(installed.installedRelease, 'src'),
  },
];

let archive: string;
let archiveLayout: InstalledLayout;

async function installedLayout(consumer: string): Promise<InstalledLayout> {
  const installedDevkit = path.join(consumer, 'node_modules/stitchdevkit');
  await mkdir(installedDevkit, { recursive: true });
  await requireProcess(
    ['tar', '-xzf', archive, '--strip-components=1', '-C', installedDevkit],
    source,
  );
  return {
    ...layout,
    consumer,
    installedDevkit,
    installedRelease: path.join(installedDevkit, 'release'),
  };
}

beforeAll(async () => {
  const artifacts = await fileRoots('lane-artifacts-');
  archive = (await packSdkArtifact(path.join(source, 'packages/sdk'), artifacts))
    .archivePath;
  archiveLayout = await installedLayout(await fileRoots('lane-source-roots-'));
}, 120_000);

describe('replaceFound', () => {
  test('replaces a literal that occurs once', () => {
    expect(replaceFound('a(x)b', '(x)', '$&', 'file')).toBe('a$&b');
  });

  test('refuses a literal the source no longer contains', () => {
    expect(() => replaceFound('a(y)b', '(x)', 'z', 'file')).toThrow(
      'file: expected the source literal (x) exactly once, found 0',
    );
  });

  test('refuses a literal that matches more than one place', () => {
    expect(() => replaceFound('(x)(x)', '(x)', 'z', 'file')).toThrow('found 2');
  });
});

describe('the lane description matches the test directories', () => {
  const packages = [
    { directory: 'packages/sdk/test', names: CORE_LANE_TESTS },
    { directory: 'packages/sdk/release/test', names: RELEASE_LANE_TESTS },
  ];

  test.each(packages)(
    'every listed test exists in $directory',
    async ({ directory, names }) => {
      expect(names.length).toBeGreaterThan(0);
      for (const name of names)
        expect(await Bun.file(path.join(source, directory, name)).exists(), name).toBe(
          true,
        );
    },
  );

  test('a test is listed once and run once', () => {
    const arguments_ = laneTestArguments();
    expect(new Set(arguments_).size).toBe(arguments_.length);
    expect(arguments_).toContain(`${CORE_TESTS_DIRECTORY}/${CORE_LANE_TESTS[0]}`);
  });

  /* A literal the tests stopped using would leave the lane running source paths. */
  test('every substitution still finds its literal in the SDK tests', async () => {
    expect(Object.keys(CORE_SUBSTITUTIONS).length).toBeGreaterThan(0);
    for (const name of Object.keys(CORE_SUBSTITUTIONS)) {
      const original = await readFile(
        path.join(source, 'packages/sdk/test', name),
        'utf8',
      );
      const adapted = adaptLaneFile({
        source: original,
        name,
        fromDirectory: path.dirname(path.join(source, 'packages/sdk/test', name)),
        sourceRoots: installedSourceRoots(archiveLayout),
        substitutions: CORE_SUBSTITUTIONS,
        layout,
      });
      for (const substitution of CORE_SUBSTITUTIONS[name] ?? [])
        expect(adapted).toContain(substitution.replacement(layout));
    }
  });
});

test('a stale literal is refused with the file it was looked for in', () => {
  expect(() =>
    adaptLaneFile({
      source: 'const here = 1;\n',
      name: 'consumer-owner-native.test.ts',
      fromDirectory: path.join(source, 'packages/sdk/test'),
      sourceRoots: installedSourceRoots(layout),
      substitutions: CORE_SUBSTITUTIONS,
      layout,
    }),
  ).toThrow('consumer-owner-native.test.ts: expected the source literal');
});

test('the installed lane copies source fixtures while an ignored browser probe is live', async () => {
  const tree = await tempRoot('lane-tree-');
  const core = 'packages/sdk/test';
  const release = 'packages/sdk/release/test';
  const inputs = (await trackedFiles(source)).filter(
    (file) =>
      file === '.gitignore' ||
      SHARED_TEST_SUPPORT_FILES.includes(file) ||
      file.startsWith(`${core}/`) ||
      file.startsWith(`${release}/`),
  );
  for (const file of inputs) {
    const target = path.join(tree, file);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(source, file), target);
  }
  const probe = '.chromium-probe-live';
  const marker = path.join(probe, 'sentinel.ts');
  await mkdir(path.join(tree, release, probe));
  await writeFile(path.join(tree, release, marker), 'export const transient = true;');
  const asset = 'fixtures/extra input.bin';
  const bytes = new Uint8Array([0, 9, 255]);
  await writeFile(path.join(tree, core, asset), bytes);
  const fixture = path.join(release, 'fixtures/bundled-apps-cli.ts');
  for (const checkout of [false, true]) {
    if (checkout) {
      await git(tree, 'init', '-q');
      await git(tree, 'add', fixture);
    }
    const consumer = await tempRoot('lane-probe-');
    await installLaneTests({ source: tree, layout: await installedLayout(consumer) });
    expect(await Bun.file(path.join(consumer, marker)).exists()).toBe(false);
    expect(
      await Bun.file(path.join(consumer, CORE_TESTS_DIRECTORY, asset)).bytes(),
    ).toEqual(bytes);
    for (const name of laneTestArguments())
      expect(await Bun.file(path.join(consumer, name)).exists(), name).toBe(true);
    expect(
      await Bun.file(path.join(consumer, 'fixtures/bundled-apps-cli.ts')).exists(),
    ).toBe(true);
  }
  await rm(path.join(tree, fixture));
  const broken = await installedLayout(await tempRoot('lane-missing-'));
  await expect(installLaneTests({ source: tree, layout: broken })).rejects.toThrow(
    'Lane substitutions name test files that do not exist: fixtures/bundled-apps-cli.ts',
  );
});

test('the installed tests point at the archives and carry their fixtures', async () => {
  const consumer = await tempRoot('lane-tests-');
  const installed = await installedLayout(consumer);
  await installLaneTests({ source, layout: installed });
  const install = await readFile(
    path.join(consumer, 'consumer-owner-install.test.ts'),
    'utf8',
  );
  expect(install).toContain(
    `from '${path.join(installed.installedDevkit, 'src/package-root.js')}'`,
  );
  expect(install).toContain(
    `from '${path.join(installed.installedRelease, 'src/host-apps/install.js')}'`,
  );
  expect(install).not.toContain("from '../../src/package-root'");
  const failure = await readFile(path.join(consumer, 'actions-watcher.test.ts'), 'utf8');
  expect(failure).toContain(
    `from '${path.join(installed.installedDevkit, 'src/command-error.js')}'`,
  );
  expect(failure).not.toContain(
    path.join(installed.installedRelease, 'src/command-error.js'),
  );
  const snapshotFixture = await readFile(
    path.join(consumer, 'fixtures/resident-held-read.ts'),
    'utf8',
  );
  expect(snapshotFixture).toContain(
    `from '${path.join(installed.installedRelease, 'src/host-apps/profile.js')}'`,
  );
  const appsCliFixture = await readFile(
    path.join(consumer, 'fixtures/bundled-apps-cli.ts'),
    'utf8',
  );
  expect(appsCliFixture).toContain(
    JSON.stringify(path.join(installed.installedRelease, 'src/apps/cli.js')),
  );
  expect(appsCliFixture).not.toContain(
    "path.resolve(import.meta.dir, '../../src/apps/cli.ts')",
  );
  const native = await readFile(
    path.join(consumer, CORE_TESTS_DIRECTORY, 'consumer-owner-native.test.ts'),
    'utf8',
  );
  expect(native).toContain(path.join(installed.installedDevkit, 'src/update-cli.ts'));
  expect(native).not.toMatch(/from '\.\.\/src/);
  const ownerFixture = await readFile(
    path.join(consumer, CORE_TESTS_DIRECTORY, 'fixtures/consumer-owner.ts'),
    'utf8',
  );
  expect(ownerFixture).toContain(
    `packageRoot: ${JSON.stringify(installed.installedDevkit)}`,
  );
  expect(ownerFixture).not.toContain("path.resolve(import.meta.dir, '../..')");
  expect(ownerFixture).toContain(
    `const sourceRoot = ${JSON.stringify(path.join(installed.installedDevkit, 'src'))}`,
  );
  const workerFixture = await readFile(
    path.join(consumer, CORE_TESTS_DIRECTORY, 'fixtures/consumer-owner-inputs.ts'),
    'utf8',
  );
  expect(workerFixture).toContain("'consumer-update/transaction.js'");
  expect(workerFixture).toContain("'consumer-update/update.js'");
  for (const name of laneTestArguments())
    expect(await Bun.file(path.join(consumer, name)).exists(), name).toBe(true);
  for (const module of [
    'maintenance-verification-cli',
    'maintenance-verification-config',
  ]) {
    const copy = await Bun.file(
      path.join(installed.installedRelease, 'test/fixtures', `${module}.ts`),
    ).text();
    // The copy sits inside the installed package, where the sources it imports are emitted `.js`.
    expect(copy).toBe(
      bindInstalledTestImports(
        await Bun.file(
          path.join(source, 'packages/sdk/release/test/fixtures', `${module}.ts`),
        ).text(),
        path.join(source, 'packages/sdk/release/test/fixtures'),
        installedSourceRoots(installed),
      ),
    );
    // Its sibling fixtures are copied beside it as `.ts`; what it reaches in `src` is `.js`.
    expect(copy).not.toMatch(/from '(?:\.\.\/)+src\/[^']*\.ts'/);
    expect(await Bun.file(path.join(consumer, 'fixtures', `${module}.ts`)).exists()).toBe(
      false,
    );
  }
  const maintenance = await readFile(
    path.join(consumer, 'database-maintenance-recovery-transport.test.ts'),
    'utf8',
  );
  expect(maintenance).toContain(
    `from '${path.join(installed.installedRelease, 'test/fixtures/maintenance-verification-config')}'`,
  );
});

/*
 * The copied tests import the shared test-support modules from the repository's root
 * `test/`, which a consumer does not have. The lane ships its own copies and rebinds the
 * imports, so no copied file may still reach one by its path in the source tree.
 */
const importsHelperBySourcePath = (text: string, helper = 'temp-root'): boolean =>
  new RegExp(
    `(?:from\\s+|import\\s*\\(?\\s*)(['"])\\.{1,2}\\/(?:[^'"]*\\/)?test\\/fixtures\\/${helper}(?:\\.ts)?\\1`,
  ).test(text);

test('no installed test reaches the shared helper by its source path', async () => {
  const consumer = await tempRoot('lane-escape-');
  const installed = await installedLayout(consumer);
  await installLaneTests({ source, layout: installed });
  const stale: string[] = [];
  const rebound: Record<string, number> = {};
  const copies = new Map<string, string>();
  for (const file of SHARED_TEST_SUPPORT_FILES) {
    const helper = path.basename(file, '.ts');
    const copy = path.join(consumer, SHARED_TEST_SUPPORT_DIRECTORY, helper);
    /* The copy differs from its source only where it names a module of the package: that is the installed one. */
    expect(await Bun.file(`${copy}.ts`).text()).toBe(
      bindInstalledTestImports(
        await Bun.file(path.join(source, file)).text(),
        path.dirname(path.join(source, file)),
        installedSourceRoots(installed),
      ),
    );
    copies.set(helper, copy);
    rebound[helper] = 0;
  }
  let scanned = 0;
  let owningAnchors = 0;
  for await (const name of new Bun.Glob('**/*.ts').scan({ cwd: consumer })) {
    if (
      name.startsWith('node_modules/') &&
      !name.startsWith('node_modules/stitchdevkit/release/test/')
    )
      continue;
    scanned += 1;
    const text = await readFile(path.join(consumer, name), 'utf8');
    expect(text, name).not.toContain(
      path.join(installed.installedRelease, 'src/package-root.js'),
    );
    expect(text, name).not.toMatch(/from ['"](?:\.\.\/)+src\/package-root(?:\.ts)?['"]/);
    if (
      text.includes(
        `from '${path.join(installed.installedDevkit, 'src/package-root.js')}'`,
      )
    )
      owningAnchors += 1;
    for (const [helper, copy] of copies) {
      if (importsHelperBySourcePath(text, helper)) stale.push(`${name}: ${helper}`);
      if (text.includes(`'${copy}'`)) rebound[helper] = (rebound[helper] ?? 0) + 1;
    }
  }
  /* The scan must have read the copies and found the rebinding of each, or an empty finding says nothing. */
  expect(scanned).toBeGreaterThan(100);
  expect(owningAnchors).toBeGreaterThan(0);
  for (const [helper, count] of Object.entries(rebound))
    expect([helper, count > 0]).toEqual([helper, true]);
  expect(stale).toEqual([]);
});

test('the check sees a copy that was not rebound, and not one that was', () => {
  expect(
    importsHelperBySourcePath(
      "import { temporaryRoots } from '../../../test/fixtures/temp-root';",
    ),
  ).toBeTrue();
  expect(
    importsHelperBySourcePath(
      "import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';",
    ),
  ).toBeTrue();
  expect(
    importsHelperBySourcePath(
      "import { temporaryRoots } from '/consumer/test-support/temp-root';",
    ),
  ).toBeFalse();
  expect(
    importsHelperBySourcePath("import { x } from './fixtures/run-process';"),
  ).toBeFalse();
  expect(
    importsHelperBySourcePath(
      "import { runProcess } from '../../../test/fixtures/run-process';",
      'run-process',
    ),
  ).toBeTrue();
  expect(
    importsHelperBySourcePath(
      "import { runProcess } from '../../../test/fixtures/run-process';",
    ),
  ).toBeFalse();
});

/*
 * Bun starts the slowest files first when it has their durations. The suite skips the lane's
 * native-owner proofs and records the time of a skip, so the lane reads a schedule it measured
 * itself, under the paths it runs the files at; a file without one starts after every file with one.
 */
describe('the lane starts its longest files first', () => {
  test('every file the lane runs has a duration the lane measured, and no file it does not run has one', async () => {
    const recorded: Record<string, number> = JSON.parse(
      await readFile(INSTALLED_TIMINGS_FILE, 'utf8'),
    ).files;
    expect(Object.keys(recorded).toSorted()).toEqual(laneTestArguments().toSorted());
  });

  test('the native-owner proofs are scheduled by what they take in the lane, not by a skip', async () => {
    const recorded: Record<string, number> = JSON.parse(
      await readFile(INSTALLED_TIMINGS_FILE, 'utf8'),
    ).files;
    const suite: Record<string, number> = JSON.parse(
      await readFile(path.join(source, 'test/test-timings.json'), 'utf8'),
    ).files;
    const proof = 'resident-consumer-filesystem.test.ts';
    expect(suite[`packages/sdk/release/test/${proof}`]).toBeLessThan(1_000);
    expect(recorded[proof]).toBeGreaterThan(2_000);
  });
});
