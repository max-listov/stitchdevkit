import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gateInputDigest } from '../packages/sdk/src/accountability/digests.ts';
import { inspectSelf } from '../packages/sdk/src/accountability/inspect.ts';
import { verifySelf } from '../packages/sdk/src/accountability/verify.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../packages/sdk/src/consumer-update/owner-protocol.ts';
import { createConsumerUpdatePlan } from '../packages/sdk/src/consumer-update/plan.ts';
import {
  consumerUpdateResult,
  writtenLockfiles,
} from '../packages/sdk/src/consumer-update/schemas.ts';
import { planConsumerUpdate } from '../packages/sdk/src/consumer-update/update.ts';
import { restoreDevkitArchive } from '../packages/sdk/src/devkit-restore.ts';
import { doctorConsumer } from '../packages/sdk/src/doctor.ts';
import { fileSha256 } from '../packages/sdk/src/file-sha256.ts';
import { readGateAttestation } from '../packages/sdk/src/gate-attestation.ts';
import { verifyInstalledRelease } from '../packages/sdk/src/installed-release.ts';
import { applyPlanUnderTest } from '../packages/sdk/test/fixtures/apply-plan.ts';
import type { TestOrigin } from '../packages/sdk/test/fixtures/signed-origin.ts';
import { releaseAfterMinimum } from '../packages/sdk/test/fixtures/suite-fixture.ts';
import { readSuiteManifest } from '../scripts/suite-manifest.ts';
import { json } from './fixtures/consumer-canary-suite.ts';
import { createCanaryWorld } from './fixtures/consumer-canary-world.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

let suiteManifestPath = '';

let upgradeSuiteManifestPath = '';

let consumerRoot = '';

/** The origin that signed the three suites, and the record of the one the consumer starts on. */
let origin: TestOrigin;

/** The binding every plan, check and verification here reads the release by. */
const binding = () => ({ ...origin.binding });

function verifyConsumerSelf(input: Parameters<typeof verifySelf>[0]) {
  return verifySelf({ publicKeyPem: origin.publicKeyPem, ...input });
}

async function digestOrNull(file: string): Promise<string | null> {
  return (await Bun.file(file).exists()) ? fileSha256(file) : null;
}

beforeAll(async () => {
  ({ suiteManifestPath, upgradeSuiteManifestPath, consumerRoot, origin } =
    await createCanaryWorld({ tempRoot, upgrade: true }));
  // Three exact-source packs include the complete bundled/native closure. Their
  // aggregate setup uses the canonical test bound; each subprocess stays bounded.
}, 300_000);

const rootPackagePath = () => path.join(consumerRoot, 'package.json');

const plan = (suite: string, extra: Record<string, unknown> = {}) =>
  createConsumerUpdatePlan({
    consumerRoot,
    suiteManifestPath: suite,
    binding: binding(),
    ...extra,
  });

describe('ephemeral consumer canary', () => {
  test('updates both package boundaries, keeps the archive out of git and restores it from the origin', async () => {
    /*
     * The consumer's own formatter keeps a short array on one line, so this is
     * how the file looks before an update — and how it has to look after one.
     */
    await writeFile(
      rootPackagePath(),
      (await readFile(rootPackagePath(), 'utf8')).replace(
        /"workspaces": \[\n\s*"packages\/\*"\n\s*\]/u,
        '"workspaces": ["packages/*"]',
      ),
    );
    const planned = await planConsumerUpdate({
      consumerRoot,
      suiteManifestPath,
      binding: binding(),
    });
    const updatePlan = planned.plan;
    expect(planned.digestScan).toBe('performed');
    expect(updatePlan.items).toHaveLength(2);
    expect(updatePlan.installRoots.sort()).toEqual(
      [consumerRoot, path.join(consumerRoot, 'scripts/release')].sort(),
    );
    const dryRun = consumerUpdateResult(
      updatePlan,
      'dry-run',
      [],
      'skipped-no-prior-suite',
      await writtenLockfiles(updatePlan),
    );
    expect(JSON.stringify(dryRun)).not.toContain(consumerRoot);
    /* The lockfiles that are there, not one per install root. */
    expect(dryRun.changed.lockfiles.sort()).toEqual(
      (
        await Promise.all(
          updatePlan.installRoots.map(async (root) =>
            (await stat(path.join(root, 'bun.lock')).catch(() => null))
              ? path.relative(consumerRoot, path.join(root, 'bun.lock')) || '.'
              : null,
          ),
        )
      )
        .filter((file): file is string => file !== null)
        .sort(),
    );

    const updateResult = await applyPlanUnderTest(updatePlan);
    if (updateResult.mode === 'adoption-required') {
      throw new Error(
        `unexpected consumer adoption requirement: ${updateResult.requirement}`,
      );
    }
    expect(updateResult.mode).toBe('applied');
    const updatedScripts = JSON.parse(await readFile(rootPackagePath(), 'utf8')).scripts;
    expect(updatedScripts['release:check']).toBe(
      'bun run release:prepare && bun scripts/release/runner.ts check',
    );
    expect(updatedScripts['release:materialize']).toBeUndefined();
    /* The update changed what it came to change and reformatted nothing else. */
    expect(await readFile(rootPackagePath(), 'utf8')).toContain(
      '"workspaces": ["packages/*"]',
    );

    /* The receipt holds the signed record and the archive; the older archive is gone. */
    const installed = await verifyInstalledRelease({
      root: consumerRoot,
      publicKeyPem: origin.publicKeyPem,
    });
    expect(installed.version).toBe(releaseAfterMinimum(1));
    expect(
      await Bun.file(
        path.join(
          consumerRoot,
          `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
        ),
      ).exists(),
    ).toBeFalse();
    expect(
      await Bun.file(
        path.join(
          consumerRoot,
          `.devkit/archives/stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
        ),
      ).exists(),
    ).toBeTrue();
    expect(
      (
        await requireProcess(
          [
            'git',
            'check-ignore',
            `.devkit/archives/stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
          ],
          consumerRoot,
        )
      ).trim(),
    ).toBe(`.devkit/archives/stitchdevkit-${releaseAfterMinimum(1)}.tgz`);

    /*
     * What an update leaves in git: the receipt, the two manifests and the two lockfiles, nothing
     * binary and nothing else. A sixth path, or a binary, is a layout that costs the project history.
     */
    const listed = async (...args: string[]) =>
      (await requireProcess(['git', ...args], consumerRoot))
        .split('\n')
        .filter((line) => line !== '');
    const touched = [
      ...(await listed('diff', '--name-only', 'HEAD')),
      ...(await listed('ls-files', '--others', '--exclude-standard')),
    ].sort();
    expect(touched).toEqual(
      [
        '.devkit/dependencies.json',
        'bun.lock',
        'package.json',
        'scripts/release/bun.lock',
        'scripts/release/package.json',
      ].sort(),
    );
    const numstat = await requireProcess(
      ['git', 'diff', '--numstat', 'HEAD'],
      consumerRoot,
    );
    expect(numstat.split('\n').filter((line) => line.startsWith('-\t'))).toEqual([]);

    /* A clone has no archive: the command that restores it reads the origin and verifies the bytes. */
    const archive = path.join(
      consumerRoot,
      `.devkit/archives/stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
    );
    const archiveBytes = await readFile(archive);
    await rm(archive);
    await expect(
      verifyInstalledRelease({ root: consumerRoot, publicKeyPem: origin.publicKeyPem }),
    ).rejects.toMatchObject({ code: 'archive-missing' });
    await restoreDevkitArchive({ root: consumerRoot, binding: binding() });
    expect(Buffer.compare(await readFile(archive), archiveBytes)).toBe(0);

    /* The installed release is a different ledger from the checkout's: nothing written was tracked. */
    expect(
      (
        await inspectSelf({ root: consumerRoot, publicKeyPem: origin.publicKeyPem })
      ).dependencies.map((entry) => entry.state),
    ).toEqual(['unverified']);

    /*
     * This fixture is built to the published template, so the layout verdict is
     * DevKit checking its own canon against a real tree.
     */
    const doctor = () =>
      doctorConsumer({ root: consumerRoot, publicKeyPem: origin.publicKeyPem });
    const adopted = await doctor();
    expect(adopted.state).toBe('adopted-unverified');
    expect(adopted.checks.find((check) => check.id === 'layout')).toMatchObject({
      status: 'passed',
    });
    expect(adopted.checks.find((check) => check.id === 'runtime-graph')).toMatchObject({
      status: 'passed',
    });

    const canonicalPackageText = await readFile(rootPackagePath(), 'utf8');
    const withoutGate = JSON.parse(canonicalPackageText);
    withoutGate.scripts.gate = undefined;
    await json(rootPackagePath(), withoutGate);
    expect(
      (await doctor()).checks.find((check) => check.id === 'layout-canonical-scripts'),
    ).toMatchObject({ status: 'failed', blocking: false });
    await writeFile(rootPackagePath(), canonicalPackageText);

    /*
     * Quality is one command: the policy, Biome, the semantic scan and the import boundary. A
     * rule the project materialised that no longer matches what the package ships is refused with
     * the command that writes it again, and the command that writes it makes the check green.
     */
    await requireProcess(['bun', 'run', 'quality:check'], consumerRoot);
    const materialised = (await readdir(path.join(consumerRoot, '.devkit/plugins'))).find(
      (name) => name.endsWith('.grit'),
    );
    if (!materialised) throw new Error('The project materialised no rule');
    const ruleFile = path.join(consumerRoot, '.devkit/plugins', materialised);
    const currentRule = await readFile(ruleFile, 'utf8');
    await writeFile(ruleFile, `${currentRule}\n// left by an earlier suite\n`);
    const stale = await runProcess(['bun', 'run', 'quality:check'], consumerRoot);
    expect(stale.exitCode).not.toBe(0);
    expect(`${stale.stdout}${stale.stderr}`).toContain('devkit quality plugins');
    await requireProcess(['bun', 'run', 'quality:plugins'], consumerRoot);
    expect(await readFile(ruleFile, 'utf8')).toBe(currentRule);

    const first = await verifyConsumerSelf({ root: consumerRoot });
    expect(first.gates).toBe('executed');
    const second = await verifyConsumerSelf({ root: consumerRoot });
    expect(second.gates).toBe('reused');

    const biomePath = path.join(consumerRoot, 'biome.json');
    const biomeText = await readFile(biomePath, 'utf8');
    await json(biomePath, { extends: [] });
    /*
     * The consumer gate streams its own output on purpose: a real gate runs for
     * minutes and the operator watches it. Announcing the deliberate failure
     * keeps the lines below distinguishable from a broken build.
     */
    console.log('↓ expected consumer gate failure: biome preset removed on purpose');
    await expect(verifyConsumerSelf({ root: consumerRoot })).rejects.toThrow(
      'Consumer check failed',
    );
    await writeFile(biomePath, biomeText);

    const final = await inspectSelf({
      root: consumerRoot,
      publicKeyPem: origin.publicKeyPem,
    });
    expect(final.dependencies.map((entry) => entry.state)).toEqual(['verified']);
    const fixturePath = path.join(consumerRoot, 'fixture.ts');
    const fixtureText = await readFile(fixturePath, 'utf8');
    await writeFile(fixturePath, `${fixtureText}\n// doctor stale fixture\n`);
    const staleDoctor = await doctor();
    expect(staleDoctor.state).toBe('stale');
    /* The headline is never alone: a check names which dependency is stale and why. */
    expect(
      staleDoctor.checks
        .filter((check) => check.id === 'dependency-state')
        .map((check) => [check.status, check.blocking, check.detail]),
    ).toEqual([
      [
        'warning',
        false,
        expect.stringMatching(
          /^stitchdevkit \S+ is stale: .*gate-impacting source changed/,
        ),
      ],
    ]);
    await writeFile(fixturePath, fixtureText);
  }, 240_000);

  test('moves on to the next release, and an interrupted or tampered update leaves the tree as it was', async () => {
    await mkdir(path.join(consumerRoot, 'docs'), { recursive: true });
    await writeFile(path.join(consumerRoot, 'docs/pilot.md'), '# v0.2 pilot\n');
    const doctor = await doctorConsumer({
      root: consumerRoot,
      suiteManifestPath: upgradeSuiteManifestPath,
      publicKeyPem: origin.publicKeyPem,
    });
    expect(
      doctor.checks.filter((check) => check.blocking && check.status !== 'passed'),
    ).toEqual([]);
    expect(doctor.state).toBe('ready-for-update');
    expect(doctor.ready).toBeTrue();
    /* The command it prints is the one `scripts/consumer-update.ts` accepts: it refuses to apply. */
    expect(doctor.nextCommand).toMatch(
      /^bun run consumer:update .+ --suite .+ --dry-run$/,
    );

    /* An installed archive whose bytes are not the record's is a stale install, not a ready one. */
    const installedArchive = path.join(
      consumerRoot,
      `.devkit/archives/stitchdevkit-${releaseAfterMinimum(1)}.tgz`,
    );
    const installedArchiveBytes = await readFile(installedArchive);
    await writeFile(installedArchive, new Uint8Array([...installedArchiveBytes, 0]));
    const invalidDoctor = await doctorConsumer({
      root: consumerRoot,
      suiteManifestPath: upgradeSuiteManifestPath,
      publicKeyPem: origin.publicKeyPem,
    });
    expect(invalidDoctor.state).toBe('stale');
    expect(invalidDoctor.ready).toBeFalse();
    await writeFile(installedArchive, installedArchiveBytes);

    const stalePlan = await plan(suiteManifestPath);
    const currentRootPackage = await readFile(rootPackagePath(), 'utf8');
    await writeFile(rootPackagePath(), `${currentRootPackage}\n`);
    await expect(applyPlanUnderTest(stalePlan)).rejects.toThrow(
      'Consumer changed after update plan was created',
    );
    await writeFile(rootPackagePath(), currentRootPackage);

    const gateDigest = () =>
      gateInputDigest({
        root: consumerRoot,
        excludedPaths: ['.devkit/dependencies.json', '.devkit/gates.json'],
        excludedPatterns: ['docs/**'],
      });
    const attested = await readGateAttestation(
      path.join(consumerRoot, '.devkit/gates.json'),
    );
    if (!attested) throw new Error('The earlier gate run left no attestation');
    expect(await gateDigest()).toBe(attested.gateDigest);

    await applyPlanUnderTest(await plan(upgradeSuiteManifestPath));
    expect(
      (
        await verifyInstalledRelease({
          root: consumerRoot,
          publicKeyPem: origin.publicKeyPem,
        })
      ).version,
    ).toBe(releaseAfterMinimum(1, 1));
    expect((await verifyConsumerSelf({ root: consumerRoot })).gates).toBe('executed');
    const installedDevkitPackage = path.join(
      consumerRoot,
      'node_modules/stitchdevkit/package.json',
    );
    expect(JSON.parse(await readFile(installedDevkitPackage, 'utf8')).version).toBe(
      releaseAfterMinimum(1, 1),
    );

    /* An offered archive that changes between the plan and the write. */
    const toctouPlan = await plan(suiteManifestPath);
    const downgradeSuite = await readSuiteManifest(suiteManifestPath);
    const downgradeDevkit = downgradeSuite.packages.find(
      (entry) => entry.name === 'stitchdevkit',
    );
    if (!downgradeDevkit) throw new Error('Downgrade SDK entry is unavailable');
    const downgradeArchivePath = path.join(
      path.dirname(suiteManifestPath),
      downgradeDevkit.archive,
    );
    const downgradeArchive = await readFile(downgradeArchivePath);
    await writeFile(downgradeArchivePath, new Uint8Array([...downgradeArchive, 0]));
    await expect(applyPlanUnderTest(toctouPlan)).rejects.toThrow(
      'package archive checksum mismatch',
    );
    await writeFile(downgradeArchivePath, downgradeArchive);
    expect(JSON.parse(await readFile(installedDevkitPackage, 'utf8')).version).toBe(
      releaseAfterMinimum(1, 1),
    );

    /* A suite manifest that changes between the plan and the write. */
    const suiteToctouPlan = await plan(suiteManifestPath);
    const suiteManifestBytes = await readFile(suiteManifestPath);
    await writeFile(suiteManifestPath, new Uint8Array([...suiteManifestBytes, 0]));
    await expect(applyPlanUnderTest(suiteToctouPlan)).rejects.toThrow(
      'Staged suite manifest disagrees with update plan',
    );
    await writeFile(suiteManifestPath, suiteManifestBytes);
    expect(JSON.parse(await readFile(installedDevkitPackage, 'utf8')).version).toBe(
      releaseAfterMinimum(1, 1),
    );

    /* A file the consumer keeps beside the archives is never taken for the updater's. */
    const foreignFile = path.join(consumerRoot, '.devkit/archives/consumer-owned.txt');
    await writeFile(foreignFile, 'consumer-owned\n');
    await expect(plan(suiteManifestPath).then(applyPlanUnderTest)).rejects.toThrow();
    expect(await readFile(foreignFile, 'utf8')).toBe('consumer-owned\n');
    await rm(foreignFile);

    /* An install that fails halfway restores every file the update controls. */
    const rollbackPlan = await plan(suiteManifestPath);
    const controlledFiles = [
      rollbackPlan.receiptPath,
      ...rollbackPlan.retiredFiles,
      ...Object.keys(rollbackPlan.packageContents),
      ...rollbackPlan.items.map((entry) => entry.targetArchive),
      ...rollbackPlan.installRoots.map((root) => path.join(root, 'bun.lock')),
    ];
    const beforeFailure = new Map<string, string | null>();
    for (const file of controlledFiles) beforeFailure.set(file, await digestOrNull(file));
    const missingInstallRoot = path.join(consumerRoot, 'missing-install-root');
    await expect(
      applyPlanUnderTest({
        ...rollbackPlan,
        installRoots: [...rollbackPlan.installRoots, missingInstallRoot],
      }),
    ).rejects.toMatchObject({
      code: 'ENOENT',
      path: missingInstallRoot,
      syscall: 'stat',
    });
    for (const [file, expected] of beforeFailure) {
      expect(await digestOrNull(file)).toBe(expected);
    }
    expect(JSON.parse(await readFile(installedDevkitPackage, 'utf8')).version).toBe(
      releaseAfterMinimum(1, 1),
    );
    // Real bundled graphs, two install boundaries and rollback controls exceed the
    // former 120s end-to-end budget; individual subprocess bounds remain unchanged.
  }, 240_000);
});
