import { beforeAll, describe, expect, test } from 'bun:test';
import { copyFile, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConsumerReceiptSchema } from '../packages/sdk/src/accountability/schemas.ts';
import { createConsumerUpdatePlan } from '../packages/sdk/src/consumer-update/plan.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { PackageArtifactManifestSchema } from '../packages/sdk/src/package-artifact.ts';
import {
  createTestOrigin,
  type TestOrigin,
} from '../packages/sdk/test/fixtures/signed-origin.ts';
import {
  createSuiteManifest,
  readSuiteManifest,
  writeSuiteManifest,
} from '../scripts/suite-manifest.ts';
import { json } from './fixtures/consumer-canary-suite.ts';
import { createCanaryWorld } from './fixtures/consumer-canary-world.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

let temporaryRoot = '';
let suiteManifestPath = '';
let consumerRoot = '';
/** The origin that signed the suites the consumer is planned against. */
let origin: TestOrigin;

beforeAll(async () => {
  ({ temporaryRoot, suiteManifestPath, consumerRoot, origin } = await createCanaryWorld({
    tempRoot,
    upgrade: false,
  }));
}, 300_000);

/** The binding every plan here reads the release by. */
const binding = () => ({ ...origin.binding });

const receiptPathOf = () => path.join(consumerRoot, '.devkit/dependencies.json');

const rootPackagePath = () => path.join(consumerRoot, 'package.json');

const plan = (suite: string, extra: Record<string, unknown> = {}) =>
  createConsumerUpdatePlan({
    consumerRoot,
    suiteManifestPath: suite,
    binding: binding(),
    ...extra,
  });

describe('ephemeral consumer canary: what the layout cannot trust', () => {
  test('refuses what the layout cannot trust, and writes nothing while it does', async () => {
    const receiptText = await readFile(receiptPathOf(), 'utf8');
    const receipt = ConsumerReceiptSchema.parse(JSON.parse(receiptText));
    const before = async () => ({
      receipt: await readFile(receiptPathOf(), 'utf8'),
      package: await readFile(rootPackagePath(), 'utf8'),
    });
    const untouched = await before();

    /* A package file the receipt names that is not there. */
    await json(receiptPathOf(), { ...receipt, packageFiles: ['missing-package.json'] });
    await expect(plan(suiteManifestPath)).rejects.toThrow();
    await writeFile(receiptPathOf(), receiptText);

    /* A declaration that points somewhere other than the archive the receipt owns. */
    const rootPackageText = untouched.package;
    const externalSpecPackage = JSON.parse(rootPackageText);
    externalSpecPackage.devDependencies.stitchdevkit =
      'file:../../../outside-consumer.tgz';
    await json(rootPackagePath(), externalSpecPackage);
    await expect(plan(suiteManifestPath)).rejects.toThrow(
      'declaration does not point to its receipt-owned archive',
    );
    await writeFile(rootPackagePath(), rootPackageText);

    /* An archive path that leaves the consumer through a symlink. */
    const outsideRoot = path.join(temporaryRoot, 'outside');
    await mkdir(outsideRoot, { recursive: true });
    const escapeLink = path.join(consumerRoot, '.devkit/escape');
    await symlink(outsideRoot, escapeLink);
    await json(receiptPathOf(), { ...receipt, archive: '.devkit/escape/sdk.tgz' });
    await expect(plan(suiteManifestPath)).rejects.toThrow(
      'escapes consumer root through a symlink',
    );
    await rm(escapeLink);
    await writeFile(receiptPathOf(), receiptText);

    /*
     * A managed package boundary and a project-owned deploy command do not
     * prove adoption of the DevKit release engine. Updating this layout must
     * leave its scripts executable rather than installing a dead command.
     */
    const noEnginePackage = JSON.parse(rootPackageText);
    delete noEnginePackage.scripts['release:check'];
    delete noEnginePackage.scripts['release:prepare'];
    const runnerPath = path.join(consumerRoot, 'scripts/release/runner.ts');
    const runnerText = await readFile(runnerPath, 'utf8');
    await json(rootPackagePath(), noEnginePackage);
    await rm(runnerPath);
    const noEngineNextPackage = JSON.parse(
      (await plan(suiteManifestPath)).packageContents[rootPackagePath()] ?? '{}',
    );
    expect(noEngineNextPackage.scripts.deploy).toBe(noEnginePackage.scripts.deploy);
    expect(noEngineNextPackage.scripts['release:check']).toBeUndefined();
    await writeFile(runnerPath, runnerText);
    const partialPackage = structuredClone(noEnginePackage);
    partialPackage.scripts['release:check'] = 'bun run project:check';
    await json(rootPackagePath(), partialPackage);
    const partialNextPackage = JSON.parse(
      (await plan(suiteManifestPath)).packageContents[rootPackagePath()] ?? '{}',
    );
    expect(partialNextPackage.scripts['release:check']).toBe('bun run project:check');
    await writeFile(rootPackagePath(), rootPackageText);

    /* An offered archive that is not the bytes its suite names. */
    const suite = await readSuiteManifest(suiteManifestPath);
    const devkitEntry = suite.packages.find((entry) => entry.name === 'stitchdevkit');
    if (!devkitEntry) throw new Error('SDK suite entry is unavailable');
    const devkitArchivePath = path.join(
      path.dirname(suiteManifestPath),
      devkitEntry.archive,
    );
    const devkitArchive = await readFile(devkitArchivePath);
    await writeFile(devkitArchivePath, new Uint8Array([...devkitArchive, 0]));
    await expect(plan(suiteManifestPath)).rejects.toThrow(
      'package archive checksum mismatch',
    );
    await writeFile(devkitArchivePath, devkitArchive);

    /* A suite whose archive manifest names another source. */
    const badSourceRoot = path.join(temporaryRoot, 'bad-source-suite');
    await mkdir(badSourceRoot, { recursive: true });
    for (const entry of suite.packages) {
      await copyFile(
        path.join(path.dirname(suiteManifestPath), entry.archive),
        path.join(badSourceRoot, entry.archive),
      );
      await copyFile(
        path.join(path.dirname(suiteManifestPath), entry.manifest),
        path.join(badSourceRoot, entry.manifest),
      );
    }
    const badDevkitManifestPath = path.join(badSourceRoot, devkitEntry.manifest);
    const badDevkitManifest = PackageArtifactManifestSchema.parse(
      JSON.parse(await readFile(badDevkitManifestPath, 'utf8')),
    );
    await json(badDevkitManifestPath, {
      ...badDevkitManifest,
      sourceSha: '2'.repeat(40),
    });
    const badSourceSuitePath = await writeSuiteManifest(
      badSourceRoot,
      createSuiteManifest({
        version: suite.version,
        sourceSha: suite.sourceSha,
        packages: await Promise.all(
          suite.packages.map(async (entry) => ({
            ...entry,
            manifestSha256: await fileSha256(path.join(badSourceRoot, entry.manifest)),
          })),
        ),
      }),
    );
    await expect(plan(badSourceSuitePath)).rejects.toThrow(
      'stitchdevkit manifest disagrees with the suite',
    );

    /* Origin evidence for another suite than the one offered. */
    await expect(
      plan(suiteManifestPath, {
        releaseOrigin: {
          kind: 'internal',
          version: suite.version,
          sourceSha: suite.sourceSha,
          suiteDigest: '6'.repeat(64),
          releaseDigest: '3'.repeat(64),
          sourceArchiveSha256: '4'.repeat(64),
          producerKeyId: '5'.repeat(64),
        },
      }),
    ).rejects.toThrow('Internal release origin evidence disagrees with the suite');

    /* The negative control of the whole layout: a machine that approved another key trusts none of it. */
    const stranger = await createTestOrigin({
      root: await tempRoot('devkit-canary-stranger-'),
    });
    await expect(
      createConsumerUpdatePlan({
        consumerRoot,
        suiteManifestPath,
        binding: { ...stranger.binding },
      }),
    ).rejects.toThrow();

    expect(await before()).toEqual(untouched);
  }, 120_000);
});
