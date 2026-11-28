import { copyFile, mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import {
  type ConsumerInstallDeclaration,
  createConsumerInstallPlan,
} from '../../src/consumer-update/install.ts';
import { writeConsumerOriginProfile } from '../../src/consumer-update/origin-profile-write.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { releaseOriginPublicKey } from '../../src/release-origin-identity.ts';
import {
  promoteReleaseOrigin,
  stageReleaseOrigin,
} from '../../src/release-origin-publish.ts';
import { readSuiteManifest } from '../../src/suite.ts';
import { applyPlanUnderTest } from './apply-plan.ts';
import { type OwnerSuiteShape, prepareOwnerInputs } from './consumer-owner-inputs.ts';

const sourceRoot = path.resolve(import.meta.dir, '../../src');

/** Immutable binaries and archives are prepared once for a file's own module graph. */
export function createNativeOwnerInputs(root: string) {
  return prepareOwnerInputs({
    root,
    packageRoot: path.resolve(import.meta.dir, '../..'),
    sourceRoot,
    controllerSource: path.join(import.meta.dir, 'consumer-owner-controller.ts'),
    cwd: path.resolve(import.meta.dir, '../../../..'),
  });
}

export type NativeOwnerFixtureOptions = {
  inputs?: Awaited<ReturnType<typeof createNativeOwnerInputs>>;
  admissionWaitMs?: number;
  /** Leave the consumer without an installed suite, and give its controller the ownership declaration. */
  firstAdoption?: 'declared' | 'undeclared';
  /** The suite the consumer runs before the update. */
  installedVersion?: string;
  /** The release the machine's origin serves, 9.0.1 unless stated; `declaration` and `worker` say what its updater is. */
  target?: { version: string } & OwnerSuiteShape;
  /** The release the operator asks for with `--version`; the controller asks for none when absent. */
  requestVersion?: string;
  /** A genuinely packed suite, instead of the tiny synthetic worker fixture. */
  targetSuite?: { staging: string; manifestPath: string; sourceArchivePath: string };
};

export async function createNativeOwnerFixture(
  root: string,
  privateKeyPem: string,
  options: NativeOwnerFixtureOptions = {},
) {
  const inputs =
    options.inputs ?? (await createNativeOwnerInputs(path.join(root, 'inputs')));
  const consumerRoot = path.join(root, 'consumer');
  const stateRoot = path.join(root, 'owner');
  const profileRoot = path.join(root, 'machine');
  const controllerBin = path.join(root, 'devkit');
  const context = {
    stateRoot,
    controllerBin,
    profileInput: { targetRoot: profileRoot },
    heartbeatIntervalMs: 20,
    admissionWaitMs: options.admissionWaitMs ?? 30_000,
  };
  await mkdirExactMode(stateRoot, { mode: 0o700, recursive: false });
  await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
  await writeFile(
    path.join(consumerRoot, 'package.json'),
    JSON.stringify({
      name: 'native-owner-consumer',
      private: true,
      scripts: { 'devkit:verify': 'bun -e "process.exit(0)"' },
    }),
  );
  await writeFile(
    path.join(consumerRoot, '.devkit/gate.json'),
    JSON.stringify({
      schemaVersion: 1,
      commands: ['bun run gate'],
      impact: { excludedPaths: [] },
      attestationPath: '.devkit/gates.json',
    }),
  );
  await requireProcess(['git', 'init', '-q'], consumerRoot);
  const declaration: ConsumerInstallDeclaration = {
    schemaVersion: 1,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFile: 'package.json',
        section: 'devDependencies',
      },
    ],
  };
  const originRoot = path.join(root, 'origin');
  const publicKeyPem = releaseOriginPublicKey(privateKeyPem);
  /* Publishes a suite into this fixture's origin, signed, the way the release owner would. */
  const publish = async (suitePath: string, sourceArchive: string) => {
    const staged = await stageReleaseOrigin({
      originRoot,
      suiteManifestPath: suitePath,
      sourceArchivePath: sourceArchive,
      privateKeyPem,
      producerId: 'native-owner-test',
      publishedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      retentionUntil: new Date(Date.now() + 7200_000).toISOString(),
    });
    await promoteReleaseOrigin({
      originRoot,
      stagedManifestPath: staged.stagedManifestPath,
      publicKeyPem,
    });
  };
  if (!options.firstAdoption) {
    const initial = await inputs.suite(options.installedVersion ?? '9.0.0', false);
    const initialSource = path.join(root, 'initial-source.tar.gz');
    await writeFile(initialSource, 'initial source fixture');
    await publish(initial.manifestPath, initialSource);
    await applyPlanUnderTest(
      await createConsumerInstallPlan({
        consumerRoot,
        suiteManifestPath: initial.manifestPath,
        declaration,
        binding: { originRoot, publicKeyPem },
      }),
    );
  }
  const target =
    options.targetSuite ??
    (await inputs.suite(options.target?.version ?? '9.0.1', true, options.target));
  const sourceArchivePath =
    options.targetSuite?.sourceArchivePath ?? path.join(root, 'source.tar.gz');
  if (!options.targetSuite) await writeFile(sourceArchivePath, 'source fixture');
  await publish(target.manifestPath, sourceArchivePath);
  const publicKeyPath = path.join(root, 'approved.pem');
  await writeFile(publicKeyPath, publicKeyPem);
  await writeConsumerOriginProfile({
    originRoot,
    publicKeyPath,
    targetRoot: profileRoot,
  });
  await copyFile(inputs.controllerBin, controllerBin);
  await writeFile(
    path.join(stateRoot, 'controller.json'),
    JSON.stringify({
      schema: 'consumer-update-controller/v1',
      executable: controllerBin,
      digest: await fileSha256(controllerBin),
      workerExecutable: await realpath(process.execPath),
      workerExecutableDigest: await fileSha256(process.execPath),
      version: (await readSuiteManifest(target.manifestPath)).version,
    }),
  );
  await writeFile(
    path.join(root, 'fixture.json'),
    JSON.stringify({
      context,
      consumerRoot,
      privateKeyPem,
      ...(options.firstAdoption === 'declared' ? { install: declaration } : {}),
      ...(options.requestVersion ? { version: options.requestVersion } : {}),
    }),
  );
  return { consumerRoot, stateRoot, controllerBin, context, publicKeyPem, target };
}
