import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { verifyInstalledRelease } from '../src/installed-release.ts';
import { InstalledReleaseRefusal } from '../src/installed-release-refusal.ts';
import { revokeReleaseOrigin } from '../src/release-origin-publish.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import {
  createTestOrigin,
  signedTestRecord,
  type TestOrigin,
} from './fixtures/signed-origin.ts';
import { createSuiteFixture } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();
const ARCHIVE = 'stitchdevkit-1.2.3.tgz';
const BYTES = 'the archive bytes';

/** A consumer whose receipt carries a record signed by `origin` for an archive on disk. */
async function installed(
  origin: TestOrigin,
  options: { expiresAt?: string; archiveBytes?: string } = {},
) {
  const root = await tempRoot('devkit-installed-release-');
  await mkdir(path.join(root, '.devkit/archives'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/archives', ARCHIVE),
    options.archiveBytes ?? BYTES,
  );
  await writeFile(
    path.join(root, '.devkit/dependencies.json'),
    JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version: '1.2.3',
        archiveName: ARCHIVE,
        archiveBytes: BYTES,
        ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
      }),
      archive: `.devkit/archives/${ARCHIVE}`,
      packageFiles: ['package.json'],
    }),
  );
  return root;
}

const refusal = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'accepted',
    (error: unknown) => (error instanceof InstalledReleaseRefusal ? error.code : 'other'),
  );

test('a release signed by the key the machine approved, with the archive it signs, is accepted', async () => {
  const origin = await createTestOrigin();
  const root = await installed(origin);
  const release = await verifyInstalledRelease({
    root,
    publicKeyPem: origin.publicKeyPem,
  });
  expect(release).toMatchObject({ version: '1.2.3' });
  expect(release.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
});

test('a changed archive byte, a foreign key and a forged field are three different refusals; the untouched one passes', async () => {
  const origin = await createTestOrigin();
  const foreign = await createTestOrigin();
  const root = await installed(origin);
  const key = { root, publicKeyPem: origin.publicKeyPem };
  expect(await refusal(verifyInstalledRelease(key))).toBe('accepted');

  /* One byte of the archive. */
  await writeFile(path.join(root, '.devkit/archives', ARCHIVE), `${BYTES}!`);
  expect(await refusal(verifyInstalledRelease(key))).toBe('archive-mismatch');
  await writeFile(path.join(root, '.devkit/archives', ARCHIVE), BYTES);

  /* The record is signed by a key this machine did not approve. */
  expect(
    await refusal(verifyInstalledRelease({ root, publicKeyPem: foreign.publicKeyPem })),
  ).toBe('release-foreign-key');

  /* A field of the record rewritten after it was signed. */
  const receiptFile = path.join(root, '.devkit/dependencies.json');
  const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
  receipt.release.version = '9.9.9';
  await writeFile(receiptFile, JSON.stringify(receipt));
  expect(await refusal(verifyInstalledRelease(key))).toBe('release-record-corrupt');
});

test('a revoked release is refused, and a machine without an approved key says so instead of passing', async () => {
  const fixture = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(fixture));
  const root = fixture.consumerRoot;
  const { origin } = fixture;
  expect(
    await refusal(
      verifyInstalledRelease({
        root,
        publicKeyPem: origin.publicKeyPem,
        originRoot: origin.originRoot,
      }),
    ),
  ).toBe('accepted');
  await revokeReleaseOrigin({
    originRoot: origin.originRoot,
    version: MINIMUM_CONSUMER_RELEASE,
    releaseDigest: fixture.record.releaseDigest,
    reason: 'fixture revocation',
    privateKeyPem: origin.privateKeyPem,
    producerId: 'release-owner',
  });
  expect(
    await refusal(
      verifyInstalledRelease({
        root,
        publicKeyPem: origin.publicKeyPem,
        originRoot: origin.originRoot,
      }),
    ),
  ).toBe('release-revoked');

  const empty = await tempRoot('devkit-no-profile-');
  expect(
    await refusal(verifyInstalledRelease({ root, profileInput: { targetRoot: empty } })),
  ).toBe('origin-key-unavailable');
});

test('a release past its channel expiry still verifies as installed', async () => {
  const origin = await createTestOrigin();
  const root = await installed(origin, { expiresAt: '2026-08-23T00:00:00.000Z' });
  expect(
    await refusal(verifyInstalledRelease({ root, publicKeyPem: origin.publicKeyPem })),
  ).toBe('accepted');
});
