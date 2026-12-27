import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { inspectSelf } from '../src/accountability/inspect.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { createConsumerUpdatePlan } from '../src/consumer-update/plan.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

test('zero-state plan installs real packed packages without a fabricated predecessor', async () => {
  const input = await createSuiteFixture(tempRoot);
  const plan = await createConsumerInstallPlan(input);
  expect(plan.previousIdentity).toEqual({ versions: [], sourceShas: [] });
  expect(await Bun.file(plan.receiptPath).exists()).toBe(false);
  expect((await applyPlanUnderTest(plan)).mode).toBe('applied');
  expect(
    (
      await inspectSelf({
        root: input.consumerRoot,
        publicKeyPem: input.binding.publicKeyPem,
      })
    ).dependencies.map((item) => item.state),
  ).toEqual(['unverified']);
  expect(await Bun.file(path.join(input.consumerRoot, 'bun.lock')).exists()).toBe(true);
  await expect(createConsumerInstallPlan(input)).rejects.toThrow('already has a receipt');
  expect((await createConsumerUpdatePlan(input)).previousIdentity.versions).toEqual([
    MINIMUM_CONSUMER_RELEASE,
  ]);
});

/** What Git and the editor see in the consumer: every untracked path, one per line. */
async function untrackedPaths(consumerRoot: string): Promise<string[]> {
  const listed = await requireProcess(
    ['git', 'status', '--porcelain', '--untracked-files=all'],
    consumerRoot,
  );
  return listed.split('\n').filter(Boolean).sort();
}

/**
 * A lifecycle script that writes, outside the consumer, what the install ran in: its `BUN_TMPDIR`
 * and what `git status` showed at that moment. With `fail`, it leaves an extraction behind in
 * `BUN_TMPDIR` and fails, the way an install stopped by its deadline leaves one.
 */
function observingPostinstall(observed: string, fail = false): string {
  const script = [
    `const listed = Bun.spawnSync(['git', 'status', '--porcelain', '--untracked-files=all']).stdout.toString();`,
    `await Bun.write(${JSON.stringify(observed)}, JSON.stringify({ temporary: Bun.env.BUN_TMPDIR ?? '', listed }));`,
    ...(fail
      ? [
          `await Bun.write(Bun.env.BUN_TMPDIR + '/.0123456789abcdef-0.git-dependency/README.md', 'extracted');`,
          'process.exit(9);',
        ]
      : []),
  ].join(' ');
  return `bun -e ${JSON.stringify(script)}`;
}

const ObservedInstallSchema = z.strictObject({
  temporary: z.string(),
  listed: z.string(),
});

/*
 * Bun extracts each package into `.<hash>-<n>.<name>` under `BUN_TMPDIR` before it moves it into the
 * cache; a git dependency is its whole repository, thousands of files. The transaction stages, and
 * points `BUN_TMPDIR`, outside the consumer tree, so while the install runs Git sees no staging path,
 * and afterwards the staging root is gone.
 */
test('the update install stages outside the consumer tree, which Git never sees', async () => {
  const input = await createSuiteFixture(tempRoot);
  const outside = path.dirname(input.consumerRoot);
  const observed = path.join(outside, 'observed-install.json');
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      private: true,
      scripts: { postinstall: observingPostinstall(observed) },
    }),
  );
  const plan = await createConsumerInstallPlan(input);
  expect((await applyPlanUnderTest(plan)).mode).toBe('applied');
  const during = ObservedInstallSchema.parse(
    JSON.parse(await readFile(observed, 'utf8')),
  );
  expect(during.listed).toContain('package.json');
  expect(during.listed).not.toContain('update-stage');
  expect(path.dirname(path.dirname(during.temporary))).toBe(
    path.join(outside, 'update-stages'),
  );
  expect(path.basename(path.dirname(during.temporary))).toStartWith('update-stage-');
  expect(path.basename(during.temporary)).toBe('bun-temporary');
  expect(await readdir(path.join(outside, 'update-stages'))).toEqual([]);
  expect((await untrackedPaths(input.consumerRoot)).join('\n')).not.toContain(
    '.devkit/update',
  );
});

test('a staging base inside the consumer tree is refused before anything is staged', async () => {
  const input = await createSuiteFixture(tempRoot);
  const before = await untrackedPaths(input.consumerRoot);
  await expect(
    applyPlanUnderTest(
      await createConsumerInstallPlan(input),
      [],
      'skipped-no-prior-suite',
      path.join(input.consumerRoot, '.devkit/stages'),
    ),
  ).rejects.toThrow('consumer-update-staging-inside-consumer');
  expect(await untrackedPaths(input.consumerRoot)).toEqual(before);
});

test('a first install that fails rolls back and leaves nothing in the tree or the staging base', async () => {
  const input = await createSuiteFixture(tempRoot);
  const outside = path.dirname(input.consumerRoot);
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      private: true,
      scripts: {
        postinstall: observingPostinstall(path.join(outside, 'observed.json'), true),
      },
    }),
  );
  const before = await untrackedPaths(input.consumerRoot);
  await expect(
    applyPlanUnderTest(await createConsumerInstallPlan(input)),
  ).rejects.toThrow('exit');
  expect(await untrackedPaths(input.consumerRoot)).toEqual(before);
  expect(await readdir(path.join(outside, 'update-stages'))).toEqual([]);
});

/*
 * An update whose rollback could not finish keeps its recovery files, and names where they are: in
 * the staging base, outside the tree. Here the consumer's own lifecycle script fails the install and
 * the frozen reinstall of the rollback alike, after leaving an extraction behind.
 */
test('an update whose rollback is incomplete keeps its recovery files outside the tree, by path', async () => {
  const input = await createSuiteFixture(tempRoot);
  const outside = path.dirname(input.consumerRoot);
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(input))).mode).toBe(
    'applied',
  );
  const rootPackage = path.join(input.consumerRoot, 'package.json');
  const declared = JSON.parse(await readFile(rootPackage, 'utf8'));
  await writeFile(
    rootPackage,
    `${JSON.stringify({
      ...declared,
      scripts: {
        postinstall: observingPostinstall(path.join(outside, 'observed.json'), true),
      },
    })}\n`,
  );
  const next = await createSuiteFixture(tempRoot, releaseAfterMinimum(1));
  const update = await createConsumerUpdatePlan({
    consumerRoot: input.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  const before = await untrackedPaths(input.consumerRoot);
  const failure = await applyPlanUnderTest(update).then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(AggregateError);
  const message = failure instanceof Error ? failure.message : '';
  const retained = /recovery files retained at (\S+)$/.exec(message)?.[1];
  expect(retained).toBeDefined();
  expect(path.dirname(retained ?? '')).toBe(path.join(outside, 'update-stages'));
  expect(
    await Bun.file(
      path.join(
        retained ?? '',
        'bun-temporary/.0123456789abcdef-0.git-dependency/README.md',
      ),
    ).exists(),
  ).toBe(true);
  expect(await untrackedPaths(input.consumerRoot)).toEqual(before);
});

test('workspace and standalone packages install and update through exactly two lockfiles', async () => {
  const input = await createSuiteFixture(tempRoot);
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*'] }),
  );
  for (const member of ['packages/backend', 'scripts/release']) {
    await mkdir(path.join(input.consumerRoot, member), { recursive: true });
    await writeFile(
      path.join(input.consumerRoot, member, 'package.json'),
      JSON.stringify({ name: member.replaceAll('/', '-'), private: true }),
    );
    input.declaration.packages.push({
      name: 'stitchdevkit',
      packageFile: `${member}/package.json`,
      section: 'devDependencies',
    });
  }
  const plan = await createConsumerInstallPlan(input);
  const expectedRoots = [
    input.consumerRoot,
    path.join(input.consumerRoot, 'scripts/release'),
  ];
  expect(plan.installRoots).toEqual(expectedRoots);
  expect(
    plan.preconditions[path.join(input.consumerRoot, 'packages/package.json')],
  ).toBeNull();
  expect((await applyPlanUnderTest(plan)).mode).toBe('applied');
  const backendLock = path.join(input.consumerRoot, 'packages/backend/bun.lock');
  expect(await Bun.file(backendLock).exists()).toBe(false);
  const lockCheck = async () =>
    (
      await doctorConsumer({
        root: input.consumerRoot,
        publicKeyPem: input.binding.publicKeyPem,
      })
    ).checks.find((check) => check.id === 'lockfiles');
  expect(await lockCheck()).toMatchObject({ status: 'passed' });
  const next = await createSuiteFixture(tempRoot, releaseAfterMinimum(1));
  const update = await createConsumerUpdatePlan({
    consumerRoot: input.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect(update.installRoots).toEqual(expectedRoots);
  const rollbackFiles = [
    'package.json',
    'packages/backend/package.json',
    'scripts/release/package.json',
    'bun.lock',
    'scripts/release/bun.lock',
    '.devkit/dependencies.json',
  ].map((file) => path.join(input.consumerRoot, file));
  const before = await Promise.all(rollbackFiles.map((file) => fileSha256(file)));
  const releaseFile = path.join(input.consumerRoot, 'scripts/release/package.json');
  const releaseContent = update.packageContents[releaseFile];
  if (!releaseContent) throw new Error('fixture release manifest missing');
  const failingContents = {
    ...update.packageContents,
    [releaseFile]: JSON.stringify({
      ...z.record(z.string(), z.unknown()).parse(JSON.parse(releaseContent)),
      scripts: { postinstall: 'exit 7' },
    }),
  };
  await expect(
    applyPlanUnderTest({ ...update, packageContents: failingContents }),
  ).rejects.toThrow('exit 7');
  expect(await Promise.all(rollbackFiles.map((file) => fileSha256(file)))).toEqual(
    before,
  );
  expect(await Bun.file(backendLock).exists()).toBe(false);
  expect((await applyPlanUnderTest(update)).mode).toBe('applied');
  for (const relative of [
    'package.json',
    'packages/backend/package.json',
    'scripts/release/package.json',
  ]) {
    expect(await readFile(path.join(input.consumerRoot, relative), 'utf8')).toContain(
      `stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
    );
  }
  for (const root of expectedRoots)
    expect(await readFile(path.join(root, 'bun.lock'), 'utf8')).toContain(
      `stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
    );
  expect(await Bun.file(backendLock).exists()).toBe(false);
  expect(await lockCheck()).toMatchObject({ status: 'passed' });
  const isolatedLock = path.join(input.consumerRoot, 'scripts/release/bun.lock');
  await rm(isolatedLock);
  expect(await lockCheck()).toMatchObject({
    status: 'failed',
    blocking: true,
    detail: 'missing bun.lock in: scripts/release',
  });
});

/*
 * `bun install` resolves the whole workspace whichever directory it runs in, so
 * a member the receipt never lists is installed anyway — with its `file:`
 * specifier still naming the archive this update replaces. The update rewrites
 * what the receipt declares, deletes the previous archive, and the install then
 * dies on the one declaration nobody rewrote:
 *
 *     error: ENOENT extracting tarball from <package>
 *     error: <package>@file:../../<old archive> failed to resolve
 *
 * Reproduced in a two-member workspace, where it arrives mid-transaction naming
 * a file the consumer never edited and saying nothing about the declaration
 * that is missing. Refused before anything is written instead.
 */
test('a workspace member declaring a suite package must be declared too', async () => {
  const input = await createSuiteFixture(tempRoot);
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(input))).mode).toBe(
    'applied',
  );
  const rootPackage = path.join(input.consumerRoot, 'package.json');
  const declared = JSON.parse(await readFile(rootPackage, 'utf8'));
  await writeFile(
    rootPackage,
    `${JSON.stringify({ ...declared, workspaces: ['packages/*'] }, null, 2)}\n`,
  );
  await mkdir(path.join(input.consumerRoot, 'packages/quiet'), { recursive: true });
  await writeFile(
    path.join(input.consumerRoot, 'packages/quiet/package.json'),
    '{"name":"@fixture/quiet","version":"0.0.0"}\n',
  );
  /* The denominator: a member that declares nothing is not the subject. */
  await expect(createConsumerUpdatePlan(input)).resolves.toBeDefined();

  await mkdir(path.join(input.consumerRoot, 'packages/hub'), { recursive: true });
  await writeFile(
    path.join(input.consumerRoot, 'packages/hub/package.json'),
    `${JSON.stringify({
      name: '@fixture/hub',
      version: '0.0.0',
      dependencies: {
        stitchdevkit: `file:../../.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
      },
    })}\n`,
  );
  await expect(createConsumerUpdatePlan(input)).rejects.toThrow(
    'packages/hub/package.json (stitchdevkit) declare a suite package but are not in packageFiles',
  );

  /*
   * The other half, and the one a mutation caught missing: declaring the member
   * in the receipt is what lifts the refusal. Without this the check reads as
   * "no member may declare a suite package", which is the opposite of the rule.
   */
  const receipt = path.join(input.consumerRoot, '.devkit/dependencies.json');
  const recorded = JSON.parse(await readFile(receipt, 'utf8'));
  recorded.packageFiles.push('packages/hub/package.json');
  await writeFile(receipt, `${JSON.stringify(recorded, null, 2)}\n`);
  await expect(createConsumerUpdatePlan(input)).resolves.toBeDefined();
});

test('an update preserves the consumer native updater and its explicitly selected issuer', async () => {
  const input = await createSuiteFixture(tempRoot);
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(input))).mode).toBe(
    'applied',
  );
  await mkdir(path.join(input.consumerRoot, 'scripts/release'), { recursive: true });
  await writeFile(
    path.join(input.consumerRoot, 'scripts/release/runner.ts'),
    '// runner fixture\n',
  );
  const rootPackage = path.join(input.consumerRoot, 'package.json');
  const declared = JSON.parse(await readFile(rootPackage, 'utf8'));
  await writeFile(
    rootPackage,
    `${JSON.stringify(
      {
        ...declared,
        scripts: {
          'release:prepare': 'bun scripts/release/install-dependencies.ts release',
          'release:check':
            'bun run release:prepare && bun scripts/release/runner.ts check',
          gate: 'bun run db:generate && bun run gate:source && bun run build',
          deploy: 'bun run release:prepare && bun scripts/release/deploy.ts',
          'devkit:update': 'devkit consumer-update . --issuer fixture-origin',
        },
      },
      null,
      2,
    )}\n`,
  );

  const plan = await createConsumerUpdatePlan(input);
  const scripts = JSON.parse(plan.packageContents[rootPackage] ?? '{}').scripts;
  /* A consumer's own gate is the product check its release graph may call back into. */
  expect(scripts.gate).toBe(
    'bun run db:generate && bun run gate:source && bun run build',
  );
  expect(scripts['devkit:update']).toBe(
    'devkit consumer-update . --issuer fixture-origin',
  );
  /* The project's own deploy wrapper and release install are not DevKit's to rewrite. */
  expect(scripts.deploy).toBe('bun run release:prepare && bun scripts/release/deploy.ts');
  expect(scripts['release:prepare']).toBe(
    'bun scripts/release/install-dependencies.ts release',
  );
});

test('suite placement does not invent an issuer or a consumer update script', async () => {
  const input = await createSuiteFixture(tempRoot);
  await applyPlanUnderTest(await createConsumerInstallPlan(input));
  const file = path.join(input.consumerRoot, 'package.json');
  const original = JSON.parse(await readFile(file, 'utf8'));
  const plan = await createConsumerUpdatePlan(input);
  const planned = JSON.parse(plan.packageContents[file] ?? JSON.stringify(original));
  expect(planned.scripts?.['devkit:update']).toBeUndefined();
});

test('failed first install restores absent receipt/lock and existing modules; retry is possible', async () => {
  const input = await createSuiteFixture(tempRoot);
  const file = path.join(input.consumerRoot, 'package.json');
  const original = JSON.stringify({
    name: 'fixture',
    private: true,
    scripts: { postinstall: 'exit 7' },
  });
  await writeFile(file, original);
  await mkdir(path.join(input.consumerRoot, 'node_modules'));
  await writeFile(path.join(input.consumerRoot, 'node_modules/original'), 'keep');
  const plan = await createConsumerInstallPlan(input);
  await expect(applyPlanUnderTest(plan)).rejects.toThrow();
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await Bun.file(plan.receiptPath).exists()).toBe(false);
  expect(await Bun.file(path.join(input.consumerRoot, 'bun.lock')).exists()).toBe(false);
  expect(
    await readFile(path.join(input.consumerRoot, 'node_modules/original'), 'utf8'),
  ).toBe('keep');
  await writeFile(file, '{"name":"fixture","private":true}');
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(input))).mode).toBe(
    'applied',
  );
});

test('first-install admission refuses stale inputs, escaping paths and duplicate dependency ownership', async () => {
  const input = await createSuiteFixture(tempRoot);
  const plan = await createConsumerInstallPlan(input);
  await writeFile(path.join(input.consumerRoot, 'bun.lock'), 'changed');
  await expect(applyPlanUnderTest(plan)).rejects.toThrow('changed after');
  /*
   * The archive has one place, outside git, and a declaration cannot move it: a vendor directory
   * is not a field of the declaration any more, and the unknown key is refused by name.
   */
  await expect(
    createConsumerInstallPlan({
      ...input,
      declaration: Object.assign({}, input.declaration, { vendorDirectory: '../escape' }),
    }),
  ).rejects.toThrow('vendorDirectory');
  const first = input.declaration.packages[0];
  if (!first) throw new Error('Missing fixture declaration');
  await expect(
    createConsumerInstallPlan({
      ...input,
      declaration: {
        ...input.declaration,
        packages: [...input.declaration.packages, first],
      },
    }),
  ).rejects.toThrow('existing dependency');
});
