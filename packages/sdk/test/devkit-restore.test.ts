import { expect, test } from 'bun:test';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { restoreDevkitArchive } from '../src/devkit-restore.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { verifyInstalledRelease } from '../src/installed-release.ts';
import { revokeReleaseOrigin } from '../src/release-origin-publish.ts';
import { originObjectPath } from '../src/release-origin-storage.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

/** A consumer with the archive installed outside git and the receipt committed. */
async function committedConsumer() {
  const fixture = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(fixture));
  const ignored = path.join(fixture.consumerRoot, '.gitignore');
  await writeFile(ignored, `${await readFile(ignored, 'utf8')}\nnode_modules/\n`);
  await requireProcess(['git', 'add', '-A'], fixture.consumerRoot);
  await requireProcess(
    [
      'git',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=T',
      'commit',
      '-qm',
      'adopted',
    ],
    fixture.consumerRoot,
  );
  return fixture;
}

test('the archive is not in git, and a fresh checkout installs only after the restore', async () => {
  const fixture = await committedConsumer();
  const tracked = await requireProcess(['git', 'ls-files'], fixture.consumerRoot);
  expect(tracked).not.toContain('.tgz');
  expect(tracked).not.toContain('node_modules/');

  const elsewhere = await tempRoot('devkit-fresh-checkout-');
  const clone = path.join(elsewhere, 'consumer');
  await requireProcess(['git', 'clone', '-q', fixture.consumerRoot, clone], elsewhere);

  /* The negative control: without the restore the install cannot resolve the spec, and the doctor says why. */
  const coldCache = await tempRoot('devkit-cold-bun-cache-');
  const environment = {
    PATH: Bun.env.PATH ?? '',
    HOME: Bun.env.HOME ?? '',
    TMPDIR: Bun.env.TMPDIR ?? '/tmp',
    BUN_INSTALL_CACHE_DIR: coldCache,
  };
  const blind = await runProcess(['bun', 'install', '--frozen-lockfile'], clone, {
    environment,
  });
  expect(blind.exitCode).not.toBe(0);
  const checks = (
    await doctorConsumer({ root: clone, publicKeyPem: fixture.binding.publicKeyPem })
  ).checks;
  const missing = checks.find((check) => check.id === 'devkit-archive-missing');
  expect(missing).toMatchObject({ status: 'failed', blocking: true });
  expect(missing?.detail).toContain('devkit restore');

  const restored = await restoreDevkitArchive({ root: clone, binding: fixture.binding });
  expect(restored.status).toBe('restored');
  const installed = await runProcess(['bun', 'install', '--frozen-lockfile'], clone, {
    environment,
  });
  expect(installed.exitCode, installed.stderr).toBe(0);
  expect(
    (
      await doctorConsumer({ root: clone, publicKeyPem: fixture.binding.publicKeyPem })
    ).checks.find((check) => check.id === 'installed-release'),
  ).toMatchObject({ status: 'passed' });
});

test('a restore that finds the archive in place writes nothing', async () => {
  const fixture = await committedConsumer();
  const archive = path.join(
    fixture.consumerRoot,
    `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
  );
  const before = (await stat(archive)).mtimeMs;
  const outcome = await restoreDevkitArchive({
    root: fixture.consumerRoot,
    binding: fixture.binding,
  });
  expect(outcome.status).toBe('current');
  expect((await stat(archive)).mtimeMs).toBe(before);
});

test('concurrent restores can each verify the same archive without sharing a temporary path', async () => {
  const { consumerRoot: root, binding } = await committedConsumer();
  const archive = path.join(
    root,
    `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
  );
  const bytes = await readFile(archive);
  await rm(archive);
  const outcomes = await Promise.all([
    restoreDevkitArchive({ root, binding }),
    restoreDevkitArchive({ root, binding }),
  ]);
  expect(outcomes.map((outcome) => outcome.archive)).toEqual([archive, archive]);
  expect(await readFile(archive)).toEqual(bytes);
});

test('signed package metadata cannot serve as the package archive', async () => {
  const { consumerRoot: root, binding, record, origin } = await committedConsumer();
  const metadata = record.suiteAssets.find((asset) =>
    asset.name.endsWith('.manifest.json'),
  );
  if (!metadata) throw new Error('fixture signs no package metadata');
  const receiptFile = path.join(root, '.devkit/dependencies.json');
  const receipt = await Bun.file(receiptFile).json();
  const archive = path.join('.devkit/archives', metadata.name);
  await Bun.write(receiptFile, JSON.stringify({ ...receipt, archive }));
  await expect(restoreDevkitArchive({ root, binding })).rejects.toThrow(
    'is not an archive',
  );
  expect(await Bun.file(path.join(root, archive)).exists()).toBeFalse();
  await Bun.write(
    path.join(root, archive),
    await readFile(originObjectPath(origin.originRoot, metadata.sha256)),
  );
  await expect(verifyInstalledRelease({ root, ...binding })).rejects.toThrow(
    'is not an archive',
  );
});

test('a substituted object, a missing object and a revoked release are three refusals', async () => {
  const fixture = await committedConsumer();
  const root = fixture.consumerRoot;
  const archive = path.join(
    root,
    `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
  );
  const signed = fixture.record.suiteAssets.find((asset) => asset.name.endsWith('.tgz'));
  if (!signed) throw new Error('fixture signs no archive');
  const objectPath = originObjectPath(fixture.origin.originRoot, signed.sha256);
  await rm(archive);

  /* The origin's object is not the bytes the record signs. */
  const original = await readFile(objectPath);
  await rm(objectPath);
  await writeFile(objectPath, 'substituted');
  await expect(restoreDevkitArchive({ root, binding: fixture.binding })).rejects.toThrow(
    'release-object-unavailable',
  );
  expect(await Bun.file(archive).exists()).toBeFalse();

  /* The origin does not hold the object at all. */
  await rm(objectPath);
  await expect(restoreDevkitArchive({ root, binding: fixture.binding })).rejects.toThrow(
    'release-object-unavailable',
  );
  await writeFile(objectPath, original);

  /* Held and intact, the restore works; revoked, it refuses. */
  await revokeReleaseOrigin({
    originRoot: fixture.origin.originRoot,
    version: MINIMUM_CONSUMER_RELEASE,
    releaseDigest: fixture.record.releaseDigest,
    reason: 'fixture revocation',
    privateKeyPem: fixture.origin.privateKeyPem,
    producerId: 'release-owner',
  });
  await expect(restoreDevkitArchive({ root, binding: fixture.binding })).rejects.toThrow(
    'release-revoked',
  );
  expect(await Bun.file(archive).exists()).toBeFalse();
});

test('on a machine with no origin a clone takes the archive its checkout was given', async () => {
  const fixture = await committedConsumer();
  const archive = `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`;
  const elsewhere = await tempRoot('devkit-no-origin-clone-');
  const candidate = path.join(elsewhere, 'candidate');
  await requireProcess(
    ['git', 'clone', '-q', '--shared', fixture.consumerRoot, candidate],
    elsewhere,
  );
  expect(await Bun.file(path.join(candidate, archive)).exists()).toBeFalse();

  /*
   * No binding is given and the machine holds no profile: it has no origin. The machine is a root
   * of this test's own: the run's node root is shared, and another file's profile there made this
   * one read a foreign origin.
   */
  const profileInput = { targetRoot: path.join(elsewhere, 'machine') };
  await expect(restoreDevkitArchive({ root: candidate, profileInput })).rejects.toThrow(
    'origin-key-unavailable',
  );
  const taken = await restoreDevkitArchive({
    root: candidate,
    clonedFrom: fixture.consumerRoot,
    profileInput,
  });
  expect(taken.status).toBe('restored');
  expect(await readFile(path.join(candidate, archive))).toEqual(
    await readFile(path.join(fixture.consumerRoot, archive)),
  );

  /* Bytes that are not the ones the record names are not taken, and neither is nothing. */
  const second = path.join(elsewhere, 'second');
  await requireProcess(
    ['git', 'clone', '-q', '--shared', fixture.consumerRoot, second],
    elsewhere,
  );
  await writeFile(path.join(fixture.consumerRoot, archive), 'substituted');
  await expect(
    restoreDevkitArchive({
      root: second,
      clonedFrom: fixture.consumerRoot,
      profileInput,
    }),
  ).rejects.toThrow(`is not the archive release ${MINIMUM_CONSUMER_RELEASE} signs for`);
  await rm(path.join(fixture.consumerRoot, archive));
  await expect(
    restoreDevkitArchive({
      root: second,
      clonedFrom: fixture.consumerRoot,
      profileInput,
    }),
  ).rejects.toThrow('devkit-archive-unavailable: this machine has no origin');
  expect(await Bun.file(path.join(second, archive)).exists()).toBeFalse();
});

test('a machine with an origin restores a clone from the origin, whatever its checkout holds', async () => {
  const fixture = await committedConsumer();
  const signed = fixture.record.suiteAssets.find((asset) => asset.name.endsWith('.tgz'));
  if (!signed) throw new Error('fixture signs no archive');
  const elsewhere = await tempRoot('devkit-origin-clone-');
  const candidate = path.join(elsewhere, 'candidate');
  await requireProcess(
    ['git', 'clone', '-q', '--shared', fixture.consumerRoot, candidate],
    elsewhere,
  );
  /* The checkout holds the archive and the origin does not: the origin is still the one asked. */
  await rm(originObjectPath(fixture.origin.originRoot, signed.sha256));
  await expect(
    restoreDevkitArchive({
      root: candidate,
      binding: fixture.binding,
      clonedFrom: fixture.consumerRoot,
    }),
  ).rejects.toThrow('release-object-unavailable');
});

test('a consumer of an earlier layout has nothing to restore', async () => {
  const root = await tempRoot('devkit-restore-earlier-');
  await requireProcess(['git', 'init', '-q'], root);
  await writeFile(path.join(root, 'x'), 'x');
  expect((await restoreDevkitArchive({ root })).status).toBe('not-applicable');
  await Bun.write(path.join(root, '.devkit/dependencies.json'), '{"schemaVersion":5}');
  await expect(restoreDevkitArchive({ root })).rejects.toThrow('devkit-receipt-invalid');
});
