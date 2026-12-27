import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { createConsumerUpdatePlan } from '../src/consumer-update/plan.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

/** A consumer at the minimum whose manifest disagrees with what the next release's suite installs for itself. */
async function divergentConsumer() {
  const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE, {
    stitchkit: '0.109.0',
  });
  await applyPlanUnderTest(await createConsumerInstallPlan(current));
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    { stitchkit: '0.109.1' },
    current.origin,
  );
  const manifestFile = path.join(current.consumerRoot, 'package.json');
  return { current, next, manifestFile };
}

test('an override the suite would reject is refused with every offender named and the flag that removes them', async () => {
  const { current, next, manifestFile } = await divergentConsumer();
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(
    manifestFile,
    JSON.stringify({
      ...manifest,
      overrides: { stitchkit: '0.100.0' },
      resolutions: { stitchkit: '0.99.0' },
    }),
  );
  const refusal = createConsumerUpdatePlan({
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  await expect(refusal).rejects.toThrow('devkit-sdk-dependency-override');
  await expect(refusal).rejects.toThrow('overrides["stitchkit"]');
  await expect(refusal).rejects.toThrow('resolutions["stitchkit"]');
  await expect(refusal).rejects.toThrow('--align');
});

test('--align removes the overrides and sets the divergent declaration, in the plan that would apply them', async () => {
  const { current, next, manifestFile } = await divergentConsumer();
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(
    manifestFile,
    JSON.stringify({
      ...manifest,
      devDependencies: { ...manifest.devDependencies, stitchkit: '0.108.1' },
      overrides: { stitchkit: '0.100.0' },
    }),
  );
  const plan = await createConsumerUpdatePlan({
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
    align: true,
  });
  expect(plan.alignment.applied).toBeTrue();
  expect(
    plan.alignment.findings.map((finding) => [
      finding.kind,
      finding.current,
      finding.required,
    ]),
  ).toEqual([
    ['direct-dependency', '0.108.1', '0.109.1'],
    ['override', '0.100.0', '0.109.1'],
  ]);
  const written = JSON.parse(plan.packageContents[manifestFile] ?? 'null');
  expect(written.overrides).toBeUndefined();
  expect(written.devDependencies.stitchkit).toBe('0.109.1');
  expect((await applyPlanUnderTest(plan)).mode).toBe('applied');
  /* The negative control: once aligned there is nothing left to report. */
  const again = await createConsumerUpdatePlan({
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect(again.alignment.findings).toEqual([]);
});

test('without --align a divergent declaration is reported and left alone', async () => {
  const { current, next, manifestFile } = await divergentConsumer();
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(
    manifestFile,
    JSON.stringify({
      ...manifest,
      devDependencies: { ...manifest.devDependencies, stitchkit: '0.108.1' },
    }),
  );
  const plan = await createConsumerUpdatePlan({
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect(plan.alignment).toMatchObject({ applied: false });
  expect(plan.alignment.findings).toHaveLength(1);
  expect(
    JSON.parse(plan.packageContents[manifestFile] ?? 'null').devDependencies.stitchkit,
  ).toBe('0.108.1');
});

test('an override, a divergent declaration and an import nobody declared are one report, and --align settles all three', async () => {
  const { current, next, manifestFile } = await divergentConsumer();
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(
    manifestFile,
    JSON.stringify({
      ...manifest,
      devDependencies: { ...manifest.devDependencies, stitchkit: '0.108.1' },
      overrides: { stitchkit: '0.100.0' },
    }),
  );
  /* The release boundary has a package of its own whose code imports a package the suite installs. */
  await mkdir(path.join(current.consumerRoot, 'scripts/release'), { recursive: true });
  await writeFile(
    path.join(current.consumerRoot, 'scripts/release/package.json'),
    '{"name":"release","private":true}\n',
  );
  await writeFile(
    path.join(current.consumerRoot, 'scripts/release/surface.ts'),
    "import 'stitchkit';\n",
  );
  await requireProcess(['git', 'add', '-A'], current.consumerRoot);
  const input = {
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  };
  /* Whichever refusal comes first names the others too, so the project learns it once. */
  const refusal = createConsumerUpdatePlan(input);
  await expect(refusal).rejects.toThrow(
    "Everything the suite's pins ask of this project",
  );
  await expect(refusal).rejects.toThrow('overrides.stitchkit');
  await expect(refusal).rejects.toThrow('devDependencies.stitchkit: 0.108.1 → 0.109.1');
  await expect(refusal).rejects.toThrow(
    'scripts/release/package.json dependencies.stitchkit',
  );
  /* With the flag the same tree plans, and the plan declares the import. */
  const plan = await createConsumerUpdatePlan({ ...input, align: true });
  expect(plan.alignment.findings.map((finding) => finding.kind).sort()).toEqual([
    'direct-dependency',
    'override',
    'undeclared-import',
  ]);
  const releasePackage = JSON.parse(
    plan.packageContents[
      path.join(current.consumerRoot, 'scripts/release/package.json')
    ] ?? '{}',
  );
  expect(releasePackage.dependencies.stitchkit).toBe('0.109.1');
});

test('a project that keeps materialised rules has them regenerated by the update, with or without a script of its own', async () => {
  const { current, next } = await divergentConsumer();
  const input = {
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
    align: true,
  };
  expect((await createConsumerUpdatePlan(input)).qualityPluginsCommand).toBeNull();
  await mkdir(path.join(current.consumerRoot, '.devkit/plugins'), { recursive: true });
  const plan = await createConsumerUpdatePlan(input);
  expect(plan.qualityPluginsCommand).toContain('plugins .devkit/plugins');
  /* The scripts of the project do not decide it. */
  const manifest = JSON.parse(
    await readFile(path.join(current.consumerRoot, 'package.json'), 'utf8'),
  );
  expect(manifest.scripts?.['quality:plugins']).toBeUndefined();
});

test('a declaration that points at the root catalog is judged by the catalog entry, which --align rewrites in place', async () => {
  const { current, next, manifestFile } = await divergentConsumer();
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const input = {
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  };
  const withCatalog = async (version: string) =>
    writeFile(
      manifestFile,
      JSON.stringify({
        ...manifest,
        workspaces: {
          ...(manifest.workspaces ?? { packages: [] }),
          catalog: { stitchkit: version },
        },
        devDependencies: { ...manifest.devDependencies, stitchkit: 'catalog:' },
      }),
    );
  /* The catalog already says the version the suite installs: the reference is no disagreement. */
  await withCatalog('0.109.1');
  expect((await createConsumerUpdatePlan(input)).alignment.findings).toEqual([]);
  /* The negative control: the same reference over an older entry is reported, naming the entry. */
  await withCatalog('0.108.1');
  const report = await createConsumerUpdatePlan(input);
  expect(
    report.alignment.findings.map((f) => [f.file, f.at, f.current, f.required]),
  ).toEqual([['package.json', 'workspaces.catalog.stitchkit', '0.108.1', '0.109.1']]);
  const aligned = JSON.parse(
    (await createConsumerUpdatePlan({ ...input, align: true })).packageContents[
      manifestFile
    ] ?? 'null',
  );
  expect(aligned.workspaces.catalog.stitchkit).toBe('0.109.1');
  expect(aligned.devDependencies.stitchkit).toBe('catalog:');
});

/*
 * The passport is read by the suite being installed while the plan is made: a key it refuses and
 * that only needs deleting is the plan's to remove under --align, in the same transaction, and an
 * apply without it refuses before the first write.
 */
test('a passport key the suite refuses is removed by the plan under --align and stops an apply without it', async () => {
  const { current, next } = await divergentConsumer();
  const passportFile = path.join(current.consumerRoot, '.passport.json');
  const passport = `${JSON.stringify(
    {
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo' },
      rules: { fieldOrder: ['title', 'status'], biomeProfile: 'strict' },
    },
    null,
    2,
  )}\n`;
  await writeFile(passportFile, passport);
  const input = {
    consumerRoot: current.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  };

  const reported = await createConsumerUpdatePlan(input);
  expect(reported.passport).toMatchObject({
    removed: ['rules.fieldOrder'],
    applied: false,
  });
  expect(Object.keys(reported.preconditions)).toContain(passportFile);
  expect(reported.packageContents[passportFile]).toBeUndefined();
  await expect(applyPlanUnderTest(reported)).rejects.toThrow('add --align');
  expect(await readFile(passportFile, 'utf8')).toBe(passport);

  const aligned = await createConsumerUpdatePlan({ ...input, align: true });
  expect(aligned.passport?.applied).toBe(true);
  expect((await applyPlanUnderTest(aligned)).mode).toBe('applied');
  expect(JSON.parse(await readFile(passportFile, 'utf8'))).toEqual({
    schemaVersion: 1,
    identity: { repositoryId: 'owner/repo' },
    rules: { biomeProfile: 'strict' },
  });
});
