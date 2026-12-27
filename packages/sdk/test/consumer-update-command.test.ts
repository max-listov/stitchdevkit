import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  extractTargetUpdater,
  updaterDelegation,
} from '../src/consumer-update/bootstrap.ts';
import { fetchSuite } from '../src/consumer-update/fetch.ts';
import {
  formatConsumerUpdateOutcome,
  formatConsumerUpdateSummary,
} from '../src/consumer-update/report.ts';
import {
  ConsumerUpdatePlanSchema,
  ConsumerUpdateResultSchema,
  consumerUpdateResult,
} from '../src/consumer-update/schemas.ts';
import { inspectConsumerUpdateAdoptionRequirement } from '../src/consumer-update/transaction.ts';
import { fileSha256 } from '../src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../src/package-identity.ts';
import {
  createSuiteManifest,
  type SuitePackage,
  SuiteVerificationResultSchema,
} from '../src/suite.ts';
import { createTestOrigin, publishSuite } from './fixtures/signed-origin.ts';

const tempRoot = temporaryRoots();

async function temporary(): Promise<string> {
  const root = await tempRoot('devkit-update-command-');
  return root;
}

/** A single-package suite contains its archive, artifact manifest and suite manifest. */
async function stageSuite(staging: string, version: string) {
  const sourceSha = 'a'.repeat(40);
  const packages: SuitePackage[] = [];
  const archive = `${DEVKIT_PACKAGE_NAME}-${version}.tgz`;
  const archivePath = path.join(staging, archive);
  await writeFile(archivePath, `archive:${DEVKIT_PACKAGE_NAME}`);
  const manifestPath = `${archivePath}.manifest.json`;
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      name: DEVKIT_PACKAGE_NAME,
      version,
      sourceSha,
      archive,
      sha256: await fileSha256(archivePath),
    })}\n`,
  );
  packages.push({
    name: DEVKIT_PACKAGE_NAME,
    version,
    archive,
    manifest: path.basename(manifestPath),
    sha256: await fileSha256(archivePath),
    manifestSha256: await fileSha256(manifestPath),
  });
  const suite = createSuiteManifest({ version, sourceSha, packages });
  await writeFile(
    path.join(staging, `stitchdevkit-${version}.manifest.json`),
    `${JSON.stringify(suite, null, 2)}\n`,
  );
  return suite;
}

/**
 * A signed origin holding a suite of each version, in order, and the binding a fetch reads it by.
 * A suite comes only from a signed origin, so every fetch here names one.
 */
async function originWith(...versions: string[]) {
  const origin = await createTestOrigin();
  const suites = [];
  for (const version of versions) {
    const source = path.join(await temporary(), `suite-${version}`);
    await mkdir(source, { recursive: true });
    suites.push(await stageSuite(source, version));
    await publishSuite(
      origin,
      path.join(source, `stitchdevkit-${version}.manifest.json`),
    );
  }
  return { binding: origin.binding, suites };
}

const RESULT = ConsumerUpdateResultSchema.parse({
  schemaVersion: 3,
  mode: 'applied',
  previous: { versions: ['0.2.26'], sourceShas: ['a'.repeat(40)] },
  next: {
    version: '0.2.28',
    sourceSha: 'b'.repeat(40),
    suiteDigest: 'c'.repeat(64),
  },
  changed: {
    packageFiles: ['package.json', 'scripts/release/package.json'],
    lockfiles: ['bun.lock', 'scripts/release/bun.lock'],
    artifacts: ['vendor/stitchdevkit-0.2.28.manifest.json'],
    receipt: '.devkit/dependencies.json',
  },
  verification: {
    invalidated: true,
    reason: 'managed package artifacts and suite identity changed',
    nextCommands: ["bun --no-install './node_modules/.bin/devkit-verify' ."],
  },
  historicalReferences: [],
  staleReferences: [
    {
      file: 'scripts/release/project-parity.test.ts',
      line: 39,
      name: '129f2420',
      kind: 'digest',
    },
  ],
  digestScan: 'performed',
});

/** A plan whose only interesting part is which commands follow it. */
const PLAN = {
  consumerRoot: '/consumer',
  receiptPath: '/consumer/.devkit/dependencies.json',
  version: '0.2.28',
  previousIdentity: { versions: ['0.2.26'], sourceShas: ['a'.repeat(40)] },
  nextIdentity: {
    version: '0.2.28',
    sourceSha: 'b'.repeat(40),
    suiteDigest: 'c'.repeat(64),
  },
  releaseOrigin: null,
  verificationCommand: 'bun run devkit:verify',
  qualityPluginsCommand: null,
  suiteManifest: { source: '/staging/suite.json', expectedSha256: 'c'.repeat(64) },
  release: {},
  publicKeyPem: 'fixture-key',
  retiredFiles: [],
  previousPins: [],
  items: [
    {
      name: DEVKIT_PACKAGE_NAME,
      packageFile: '/consumer/package.json',
      section: 'devDependencies',
      previousSpec: 'file:old.tgz',
      nextSpec: 'file:new.tgz',
      sourceArchive: '/staging/archive.tgz',
      expectedSha256: 'c'.repeat(64),
      expectedSourceSha: 'b'.repeat(40),
      expectedVersion: '0.2.28',
      targetArchive: '/consumer/.devkit/archives/archive.tgz',
    },
  ],
  packageContents: { '/consumer/package.json': '{}\n' },
  receiptContent: '{}\n',
  installRoots: ['/consumer'],
  preconditions: {},
};

describe('consumer update command', () => {
  /*
   * A dry run fetches into the same default staging an apply then uses, so the
   * documented two-phase flow leaves the directory populated between phases.
   * Content that verifies as exactly the requested suite is byte-for-byte what
   * a fresh copy would produce; anything else keeps the refusal.
   */
  test('reuses a staging directory holding exactly the verified suite', async () => {
    const { binding, suites } = await originWith('0.2.30', '0.2.31');
    const staging = path.join(await temporary(), 'staging');

    const first = await fetchSuite({ tag: 'v0.2.30', staging, ...binding });
    const fetched = await fetchSuite({ tag: 'v0.2.30', staging, ...binding });
    expect(fetched.suite.version).toBe('0.2.30');
    expect(fetched.suite.suiteDigest).toBe(suites[0]?.suiteDigest ?? '');
    expect(fetched.origin).toEqual(first.origin);
    expect(fetched.origin.kind).toBe('internal');

    /*
     * The wrong tag over the same bytes is not the requested suite — and the
     * refusal says which of the two problems it is. One sentence used to cover
     * both, so a stale staging path was reported the way tampered bytes are,
     * and a reader went looking for an integrity problem that was not there.
     */
    await expect(fetchSuite({ tag: 'v0.2.31', staging, ...binding })).rejects.toThrow(
      'holds a verified suite of another version',
    );
    await expect(fetchSuite({ tag: 'v0.2.31', staging, ...binding })).rejects.toThrow(
      'holds 0.2.30, and v0.2.31 was requested',
    );
  });

  /**
   * A fetched suite contains exactly its declared assets. Provenance is an
   * explicit maintainer opt-in because older updaters reject that companion.
   */
  test('a fetched suite contains exactly the single package assets', async () => {
    const { binding, suites } = await originWith('0.2.30');
    const staging = path.join(await temporary(), 'staging');

    const fetched = await fetchSuite({ tag: 'v0.2.30', staging, ...binding });

    expect(fetched.suite.suiteDigest).toBe(suites[0]?.suiteDigest ?? '');
    expect(fetched.suite.packages.map((entry) => entry.name)).toEqual(['stitchdevkit']);
    expect((await readdir(staging)).sort()).toEqual([
      'stitchdevkit-0.2.30.manifest.json',
      'stitchdevkit-0.2.30.tgz',
      'stitchdevkit-0.2.30.tgz.manifest.json',
    ]);
  });

  test('the maintainer flow asks for the provenance and gets it beside the suite', async () => {
    const { binding } = await originWith('0.2.30');
    const staging = path.join(await temporary(), 'staging');

    await fetchSuite({ tag: 'v0.2.30', staging, recordOrigin: true, ...binding });

    expect((await readdir(staging)).sort()).toEqual([
      'stitchdevkit-0.2.30.manifest.json',
      'stitchdevkit-0.2.30.origin.json',
      'stitchdevkit-0.2.30.tgz',
      'stitchdevkit-0.2.30.tgz.manifest.json',
    ]);
  });

  /* And a second run over what the first left still reuses it, either way. */
  test('a second fetch over its own verified staging reuses it', async () => {
    const { binding } = await originWith('0.2.30');
    const staging = path.join(await temporary(), 'staging');

    await fetchSuite({ tag: 'v0.2.30', staging, recordOrigin: true, ...binding });
    const again = await fetchSuite({ tag: 'v0.2.30', staging, ...binding });

    expect(again.suite.version).toBe('0.2.30');
  });

  /*
   * A suite directory holds exactly one version. Downloading beside an
   * installed suite would break verification of both, so the destination is
   * refused before the origin is read.
   */
  test('refuses to fetch into a vendored suite', async () => {
    const root = await temporary();
    const vendor = path.join(root, 'vendor', 'stitchdevkit');
    await mkdir(vendor, { recursive: true });
    await expect(
      fetchSuite({
        tag: 'v0.2.28',
        staging: vendor,
        originRoot: path.join(root, 'no-origin'),
        publicKeyPem: 'not-read-before-the-refusal',
      }),
    ).rejects.toThrow('Refusing to fetch into a vendor directory');
  });

  test('refuses a staging directory that already holds something', async () => {
    const { binding } = await originWith('0.2.28');
    const staging = path.join(await temporary(), 'staging');
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'leftover.tgz'), 'old');
    await expect(fetchSuite({ tag: 'v0.2.28', staging, ...binding })).rejects.toThrow(
      'is not a readable v0.2.28 suite',
    );
  });

  /* The public GitHub Release holds the npm archive, not a suite: there is no second place to read one. */
  test('a tag the signed origin does not hold is refused by the origin', async () => {
    const { binding } = await originWith('0.2.30');
    const staging = path.join(await temporary(), 'staging');
    await expect(fetchSuite({ tag: 'v0.2.29', staging, ...binding })).rejects.toThrow(
      'Internal release origin refused v0.2.29',
    );
    await expect(stat(staging)).rejects.toThrow('ENOENT');
  });

  /*
   * The summary is the whole interface for anyone who is not reading JSON, and
   * a stale pin is the one thing it must not bury: the consumer's own gate will
   * reject the tree until that line is edited by hand.
   */
  test('names the stale pin, its line and what comes next', () => {
    const summary = formatConsumerUpdateSummary(RESULT);
    expect(summary).toContain('0.2.26 → 0.2.28');
    expect(summary).toContain('2 package file(s), 2 lockfile(s)');
    expect(summary).toContain('scripts/release/project-parity.test.ts:39 → 129f2420');
    expect(summary).toContain('the updater does not edit them');
    expect(summary).toContain('Nothing is remembered');
    expect(summary).toContain(
      "Next: bun --no-install './node_modules/.bin/devkit-verify' .",
    );
  });

  /*
   * The commands a project's own rules need are run by the update: the ones that depend on the
   * project are materialised by a command of its own, and then the installed release is graded.
   */
  test('the next commands materialise the policy and then grade it', () => {
    const result = consumerUpdateResult(
      ConsumerUpdatePlanSchema.parse({
        ...PLAN,
        qualityPluginsCommand: 'bun run quality:plugins',
      }),
      'applied',
    );

    expect(result.verification.nextCommands).toEqual([
      'bun run quality:plugins',
      'bun run devkit:verify',
    ]);
    /* The negative control: a project with none is told only to verify. */
    expect(
      consumerUpdateResult(ConsumerUpdatePlanSchema.parse(PLAN), 'applied').verification
        .nextCommands,
    ).toEqual(['bun run devkit:verify']);
  });

  /* A project without those scripts is told only what it can run. */
  test('a project that declares no quality scripts is told to verify', () => {
    expect(
      consumerUpdateResult(ConsumerUpdatePlanSchema.parse(PLAN), 'applied').verification
        .nextCommands,
    ).toEqual(['bun run devkit:verify']);
  });

  test('says when pinned digests could not be scanned at all', () => {
    const summary = formatConsumerUpdateSummary(
      ConsumerUpdateResultSchema.parse({
        ...RESULT,
        staleReferences: [],
        digestScan: 'skipped-no-prior-suite',
      }),
    );
    expect(summary).toContain('Pinned digests were not scanned');
  });

  test('returns a typed non-mutating requirement when first adoption has no gate', async () => {
    const root = await temporary();
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(path.join(root, 'sentinel'), 'unchanged');
    const digest = 'a'.repeat(64);
    const plan = ConsumerUpdatePlanSchema.parse({
      consumerRoot: root,
      receiptPath: path.join(root, '.devkit/dependencies.json'),
      version: '0.2.28',
      previousIdentity: { versions: ['0.2.26'], sourceShas: ['a'.repeat(40)] },
      nextIdentity: {
        version: '0.2.28',
        sourceSha: 'b'.repeat(40),
        suiteDigest: digest,
      },
      releaseOrigin: null,
      verificationCommand: 'bun run devkit:verify',
      qualityPluginsCommand: null,
      suiteManifest: {
        source: path.join(root, 'source-suite.json'),
        expectedSha256: digest,
      },
      release: {},
      publicKeyPem: 'fixture-key',
      retiredFiles: [],
      previousPins: [],
      items: ['devkit'].map((name) => ({
        name: 'stitchdevkit',
        packageFile: path.join(root, 'package.json'),
        section: 'devDependencies',
        previousSpec: 'file:old.tgz',
        nextSpec: 'file:new.tgz',
        sourceArchive: path.join(root, `${name}.tgz`),
        expectedSha256: digest,
        expectedSourceSha: 'b'.repeat(40),
        expectedVersion: '0.2.28',
        targetArchive: path.join(root, `.devkit/archives/${name}.tgz`),
      })),
      packageContents: { [path.join(root, 'package.json')]: '{}\n' },
      receiptContent: '{}\n',
      installRoots: [root],
      preconditions: {},
    });

    const outcome = await inspectConsumerUpdateAdoptionRequirement(plan.consumerRoot);
    if (outcome === null)
      throw new Error('A tree without a gate declaration requires adoption');
    expect(outcome).toEqual({
      schemaVersion: 1,
      mode: 'adoption-required',
      requirement: 'missing-gate-declaration',
      path: '.devkit/gate.json',
      nextAction: {
        kind: 'define-consumer-gate-declaration',
        documentation: 'release/templates/consumer/README.md#consumer-gate-declaration',
      },
    });
    expect(formatConsumerUpdateOutcome(outcome)).toContain(
      'No consumer files were changed.',
    );
    expect(await Bun.file(path.join(root, 'sentinel')).text()).toBe('unchanged');
    expect(await readdir(path.join(root, '.devkit'))).toEqual([]);
  });

  test('distinguishes an invalid gate and accepts the strict consumer declaration', async () => {
    const root = await temporary();
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(path.join(root, '.devkit/gate.json'), '{}\n');
    expect(await inspectConsumerUpdateAdoptionRequirement(root)).toMatchObject({
      mode: 'adoption-required',
      requirement: 'invalid-gate-declaration',
    });
    await writeFile(
      path.join(root, '.devkit/gate.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        commands: ['bun run gate'],
        impact: { excludedPaths: [] },
        attestationPath: '.devkit/gates.json',
      })}\n`,
    );
    expect(await inspectConsumerUpdateAdoptionRequirement(root)).toBeNull();
  });

  /*
   * The deadlock this exists for: apply runs the installed updater, and a fix
   * inside the updater lives in the archive it has not installed yet. One hop,
   * version-equality terminated, marker-belted.
   */
  test('delegates only across versions and never twice', () => {
    expect(
      updaterDelegation({
        ownVersion: '0.2.29',
        targetVersion: '0.2.31',
        delegatedMarker: undefined,
      }),
    ).toBeTrue();
    expect(
      updaterDelegation({
        ownVersion: '0.2.31',
        targetVersion: '0.2.31',
        delegatedMarker: undefined,
      }),
    ).toBeFalse();
    expect(
      updaterDelegation({
        ownVersion: '0.2.29',
        targetVersion: '0.2.31',
        delegatedMarker: '0.2.31',
      }),
    ).toBeFalse();
  });

  /*
   * Only verified bytes may execute: the archive is re-checked against the
   * suite entry, extraction lands outside staging so the three-file suite
   * stays verifiable, and a suite without an updater CLI refuses loudly.
   */
  test('extracts the target updater from verified bytes only', async () => {
    const staging = await temporary();
    const payload = path.join(staging, 'payload');
    await mkdir(path.join(payload, 'package/src'), { recursive: true });
    await writeFile(
      path.join(payload, 'package/package.json'),
      JSON.stringify({
        name: 'stitchdevkit',
        version: '9.9.9',
        entrypoints: { update: './src/update-cli.js' },
      }),
    );
    await writeFile(
      path.join(payload, 'package/src/update-cli.js'),
      'console.log("target updater");\n',
    );
    const archive = 'stitchdevkit-9.9.9.tgz';
    requireProcessSync(
      ['tar', '-czf', path.join(staging, archive), '-C', payload, 'package'],
      process.cwd(),
    );
    await rm(payload, { recursive: true, force: true });
    const suite = SuiteVerificationResultSchema.parse({
      schemaVersion: 1,
      version: '9.9.9',
      sourceSha: 'a'.repeat(40),
      suiteDigest: 'b'.repeat(64),
      packages: [
        {
          name: 'stitchdevkit',
          version: '9.9.9',
          archive,
          manifest: `${archive}.manifest.json`,
          sha256: 'c'.repeat(64),
          manifestSha256: 'd'.repeat(64),
        },
      ],
    });
    /* Wrong digest in the suite entry: verified bytes only. */
    await expect(extractTargetUpdater({ staging, suite })).rejects.toThrow(
      'digest-mismatch',
    );

    const honest = SuiteVerificationResultSchema.parse({
      ...suite,
      packages: await Promise.all(
        suite.packages.map(async (entry) =>
          entry.name === 'stitchdevkit'
            ? { ...entry, sha256: await fileSha256(path.join(staging, entry.archive)) }
            : entry,
        ),
      ),
    });
    const extracted = await extractTargetUpdater({ staging, suite: honest });
    tempRoot.adopt(extracted.scratch.root);
    expect(extracted.scratch.root.startsWith(staging)).toBeFalse();
    expect(await Bun.file(extracted.updaterPath).text()).toContain('target updater');
    await extracted.scratch.release();
    expect(await Bun.file(extracted.updaterPath).exists()).toBeFalse();

    const ownerState = await temporary();
    const confined = await extractTargetUpdater({
      staging,
      suite: honest,
      scratchBase: ownerState,
    });
    expect(path.dirname(confined.scratch.root)).toBe(ownerState);
    expect(await Bun.file(confined.updaterPath).text()).toContain('target updater');
    await confined.scratch.release();
    expect(await Bun.file(confined.updaterPath).exists()).toBeFalse();

    await mkdir(path.join(payload, 'package/src'), { recursive: true });
    for (const metadata of [
      {
        name: '@other/package',
        version: '9.9.9',
        entrypoints: { update: './src/update-cli.js' },
      },
      {
        name: 'stitchdevkit',
        version: '9.9.8',
        entrypoints: { update: './src/update-cli.js' },
      },
      { name: 'stitchdevkit', version: '9.9.9', bin: {} },
    ]) {
      await writeFile(
        path.join(payload, 'package/package.json'),
        JSON.stringify(metadata),
      );
      requireProcessSync(
        ['tar', '-czf', path.join(staging, archive), '-C', payload, 'package'],
        process.cwd(),
      );
      const target = honest.packages.find((entry) => entry.name === 'stitchdevkit');
      if (!target) throw new Error('Target updater fixture is missing');
      target.sha256 = await fileSha256(path.join(staging, archive));
      await expect(extractTargetUpdater({ staging, suite: honest })).rejects.toThrow();
    }
  });
});
