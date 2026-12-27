import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { createConsumerUpdatePlan } from '../src/consumer-update/plan.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

test('early SHA refusal before any mutation leaves a 0600 package.json untouched in bytes, mode and mtime', async () => {
  const input = await createSuiteFixture(tempRoot);
  const packagePath = path.join(input.consumerRoot, 'package.json');
  await chmod(packagePath, 0o600);
  const pinnedTime = new Date('2025-01-15T12:00:00.000Z');
  await utimes(packagePath, pinnedTime, pinnedTime);

  const plan = await createConsumerInstallPlan(input);
  const beforeBytes = await readFile(packagePath);
  const beforeStat = await stat(packagePath);
  expect(beforeStat.mode & 0o777).toBe(0o600);

  const tamperedPlan = {
    ...plan,
    suiteManifest: {
      ...plan.suiteManifest,
      expectedSha256: '0'.repeat(64),
    },
  };
  await expect(applyPlanUnderTest(tamperedPlan)).rejects.toThrow(
    'Staged suite manifest disagrees with update plan',
  );

  const afterBytes = await readFile(packagePath);
  const afterStat = await stat(packagePath);
  expect(afterBytes).toEqual(beforeBytes);
  expect(afterStat.mode & 0o777).toBe(0o600);
  expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  expect(afterStat.ino).toBe(beforeStat.ino);
  expect(await Bun.file(plan.receiptPath).exists()).toBe(false);
});

test('failed install restores 0600 package.json bytes and mode, removes added files and newly created directories', async () => {
  const input = await createSuiteFixture(tempRoot);
  const packagePath = path.join(input.consumerRoot, 'package.json');
  const originalText = `${JSON.stringify({
    name: 'fixture',
    private: true,
    scripts: { postinstall: 'exit 7' },
  })}\n`;
  await writeFile(packagePath, originalText);
  await chmod(packagePath, 0o600);

  const plan = await createConsumerInstallPlan(input);
  const packagesDir = path.join(input.consumerRoot, '.devkit/packages');
  expect(await Bun.file(packagesDir).exists()).toBe(false);

  await expect(applyPlanUnderTest(plan)).rejects.toThrow('exit 7');

  expect(await readFile(packagePath, 'utf8')).toBe(originalText);
  expect((await stat(packagePath)).mode & 0o777).toBe(0o600);
  expect(await Bun.file(plan.receiptPath).exists()).toBe(false);
  expect(await Bun.file(path.join(input.consumerRoot, 'bun.lock')).exists()).toBe(false);
  for (const item of plan.items) {
    expect(await Bun.file(item.targetArchive).exists()).toBe(false);
  }
  await expect(stat(packagesDir)).rejects.toThrow();
});

test('failed install rollback preserves a pre-existing empty consumer directory', async () => {
  const input = await createSuiteFixture(tempRoot);
  const packagePath = path.join(input.consumerRoot, 'package.json');
  await writeFile(
    packagePath,
    `${JSON.stringify({
      name: 'fixture',
      private: true,
      scripts: { postinstall: 'exit 7' },
    })}\n`,
  );
  const preExistingEmptyDir = path.join(input.consumerRoot, '.devkit/packages');
  await mkdir(preExistingEmptyDir, { recursive: true });

  const plan = await createConsumerInstallPlan(input);
  await expect(applyPlanUnderTest(plan)).rejects.toThrow('exit 7');

  expect((await stat(preExistingEmptyDir)).isDirectory()).toBe(true);
  for (const item of plan.items) {
    expect(await Bun.file(item.targetArchive).exists()).toBe(false);
  }
});

test('successful install and update preserve 0600 and 0400 file modes on package.json', async () => {
  const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  const packagePath = path.join(input.consumerRoot, 'package.json');
  await chmod(packagePath, 0o600);

  expect((await applyPlanUnderTest(await createConsumerInstallPlan(input))).mode).toBe(
    'applied',
  );
  expect((await stat(packagePath)).mode & 0o777).toBe(0o600);

  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    input.origin,
  );
  const update = await createConsumerUpdatePlan({
    consumerRoot: input.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect((await applyPlanUnderTest(update)).mode).toBe('applied');
  expect((await stat(packagePath)).mode & 0o777).toBe(0o600);
  expect(await readFile(packagePath, 'utf8')).toContain(
    `stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
  );

  await chmod(packagePath, 0o400);
  const third = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(2),
    {},
    input.origin,
  );
  const readOnlyUpdate = await createConsumerUpdatePlan({
    consumerRoot: input.consumerRoot,
    suiteManifestPath: third.suiteManifestPath,
    binding: third.binding,
  });
  expect((await applyPlanUnderTest(readOnlyUpdate)).mode).toBe('applied');
  expect((await stat(packagePath)).mode & 0o777).toBe(0o400);
  expect(await readFile(packagePath, 'utf8')).toContain(
    `stitchdevkit-${releaseAfterMinimum(2)}.tgz`,
  );
});

test('incomplete rollback attaches the original failure as AggregateError cause', async () => {
  const input = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  expect((await applyPlanUnderTest(await createConsumerInstallPlan(input))).mode).toBe(
    'applied',
  );
  const packagePath = path.join(input.consumerRoot, 'package.json');
  const manifest = JSON.parse(await readFile(packagePath, 'utf8'));
  await writeFile(
    packagePath,
    `${JSON.stringify({ ...manifest, scripts: { postinstall: 'exit 9' } })}\n`,
  );
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    input.origin,
  );
  const update = await createConsumerUpdatePlan({
    consumerRoot: input.consumerRoot,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });

  const failure = await applyPlanUnderTest(update).then(
    () => null,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(AggregateError);
  if (failure instanceof AggregateError) {
    expect(failure.cause).toBe(failure.errors[0]);
    expect(failure.errors.length).toBeGreaterThanOrEqual(2);
  }
});

test('failed install after removing emptied retired directories restores exact directory and file modes under umask 0022 and 0077 while removing newly created directories', async () => {
  const input = await createSuiteFixture(tempRoot);
  const packagePath = path.join(input.consumerRoot, 'package.json');
  const originalPackageText = `${JSON.stringify({
    name: 'fixture',
    private: true,
    scripts: { postinstall: 'exit 7' },
  })}\n`;
  await writeFile(packagePath, originalPackageText);
  await chmod(packagePath, 0o600);

  const outerRetiredDir = path.join(input.consumerRoot, 'retired-outer');
  const innerRetiredDir = path.join(outerRetiredDir, 'inner');
  await mkdir(innerRetiredDir, { recursive: true });
  const outerRetiredFile = path.join(outerRetiredDir, 'previous-outer.tgz');
  const innerRetiredFile = path.join(innerRetiredDir, 'previous-inner.tgz');
  await writeFile(outerRetiredFile, 'outer-retired-bytes\n');
  await writeFile(innerRetiredFile, 'inner-retired-bytes\n');
  await chmod(outerRetiredFile, 0o640);
  await chmod(innerRetiredFile, 0o640);
  await chmod(innerRetiredDir, 0o700);
  await chmod(outerRetiredDir, 0o750);

  const basePlan = await createConsumerInstallPlan(input);
  const plan = {
    ...basePlan,
    retiredFiles: [innerRetiredFile, outerRetiredFile],
  };
  const packagesDir = path.join(input.consumerRoot, '.devkit/packages');
  expect(await Bun.file(packagesDir).exists()).toBe(false);

  const savedUmask = process.umask(0o022);
  try {
    await expect(applyPlanUnderTest(plan)).rejects.toThrow('exit 7');
  } finally {
    process.umask(savedUmask);
  }

  expect((await stat(outerRetiredDir)).mode & 0o777).toBe(0o750);
  expect((await stat(innerRetiredDir)).mode & 0o777).toBe(0o700);
  expect(await readFile(outerRetiredFile, 'utf8')).toBe('outer-retired-bytes\n');
  expect(await readFile(innerRetiredFile, 'utf8')).toBe('inner-retired-bytes\n');
  expect((await stat(outerRetiredFile)).mode & 0o777).toBe(0o640);
  expect((await stat(innerRetiredFile)).mode & 0o777).toBe(0o640);
  expect(await readFile(packagePath, 'utf8')).toBe(originalPackageText);
  expect((await stat(packagePath)).mode & 0o777).toBe(0o600);
  await expect(stat(packagesDir)).rejects.toThrow();

  /* Negative umask control: restrictive umask 0077 must not narrow 0750 back to 0700 on rollback. */
  const savedStrictUmask = process.umask(0o077);
  try {
    await expect(applyPlanUnderTest(plan)).rejects.toThrow('exit 7');
  } finally {
    process.umask(savedStrictUmask);
  }

  expect((await stat(outerRetiredDir)).mode & 0o777).toBe(0o750);
  expect((await stat(innerRetiredDir)).mode & 0o777).toBe(0o700);
  expect((await stat(outerRetiredFile)).mode & 0o777).toBe(0o640);
  expect((await stat(innerRetiredFile)).mode & 0o777).toBe(0o640);
  await expect(stat(packagesDir)).rejects.toThrow();
});

test('successful install removes emptied retired directories and preserves non-empty directories', async () => {
  const input = await createSuiteFixture(tempRoot);
  const emptiedDir = path.join(input.consumerRoot, 'retired-empty');
  const keptDir = path.join(input.consumerRoot, 'retired-kept');
  await mkdir(emptiedDir, { recursive: true });
  await mkdir(keptDir, { recursive: true });
  const emptiedFile = path.join(emptiedDir, 'old-only.tgz');
  const keptRetiredFile = path.join(keptDir, 'old-sibling.tgz');
  const unrelatedFile = path.join(keptDir, 'keep-me.txt');
  await writeFile(emptiedFile, 'old-only\n');
  await writeFile(keptRetiredFile, 'old-sibling\n');
  await writeFile(unrelatedFile, 'keep-me\n');
  await chmod(emptiedDir, 0o700);
  await chmod(keptDir, 0o700);

  const basePlan = await createConsumerInstallPlan(input);
  const plan = {
    ...basePlan,
    retiredFiles: [emptiedFile, keptRetiredFile],
  };

  expect((await applyPlanUnderTest(plan)).mode).toBe('applied');
  await expect(stat(emptiedDir)).rejects.toThrow();
  expect((await stat(keptDir)).mode & 0o777).toBe(0o700);
  expect(await Bun.file(keptRetiredFile).exists()).toBe(false);
  expect(await readFile(unrelatedFile, 'utf8')).toBe('keep-me\n');
});
