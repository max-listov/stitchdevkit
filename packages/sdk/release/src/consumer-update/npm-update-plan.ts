import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readConsumerReceiptFile } from '../../../src/accountability/receipt-read.ts';
import { CONSUMER_RECEIPT_PATH } from '../../../src/accountability/schemas.ts';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { committedReleasePins } from '../../../src/committed-release.ts';
import { CONSUMER_PREVIEW_RECEIPT_REL } from '../../../src/consumer-dev-delivery-spec.ts';
import { resolveConsumerInstallRoots } from '../../../src/consumer-install-roots.ts';
import { defaultConsumerInstallDeclaration } from '../../../src/consumer-update/install.ts';
import { orderInstallRootsDeepestFirst } from '../../../src/consumer-update/install-order.ts';
import { updateManifestDependencySpec } from '../../../src/consumer-update/manifest-edit.ts';
import { assertConsumerPath, consumerPath } from '../../../src/consumer-update/paths.ts';
import { parseConsumerReceipt } from '../../../src/consumer-update/receipt-layout.ts';
import { readConsumerSuiteIdentity } from '../../../src/consumer-update/update-target.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { compareSemanticVersions, DEVKIT_PACKAGE_NAME } from '../../../src/index.ts';
import {
  discoverNpmDevkitDeclarations,
  MANIFEST_MAX_BYTES,
  validateDeclaredPins,
} from '../../../src/installed-npm-declarations.ts';
import {
  type GithubReleasesNodeUpdateSource,
  readGithubReleaseHead,
} from '../node/update/source-github-releases.ts';
import { readConsumerInstallDeclaration } from './install-declaration.ts';
import type { SignedNpmArchive } from './npm-signed-archive.ts';
import type { ConsumerUpdateRun } from './run-state.ts';

type DependencySection =
  'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies';

const DEPENDENCY_SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

export interface ConsumerNpmPlan {
  mode: 'migrate-from-origin' | 'migrate-file-only' | 'npm-update' | 'first-install';
  consumerRoot: string;
  installedVersion: string | null;
  targetVersion: string;
  /** What the signed release lists for `targetVersion`; the npm archive must be these bytes. */
  signedArchive: SignedNpmArchive;
  manifestUpdates: Array<{
    file: string;
    relative: string;
    nextContent: string;
  }>;
  installRoots: string[];
  retireReceiptPath: string | null;
  retireArchivePath: string | null;
  previousPins: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function checkArchiveDirectoryOwnership(
  consumerRoot: string,
  retireArchivePath: string,
): Promise<void> {
  await assertConsumerPath(consumerRoot, retireArchivePath, 'retired archive');
  const archiveDir = path.dirname(retireArchivePath);
  const stat = await lstatOrNull(archiveDir);
  if (stat === null || !stat.isDirectory()) return;
  const entries = await readdir(archiveDir);
  const resolvedRetire = path.resolve(retireArchivePath);
  const foreign = entries.filter(
    (entry) => path.resolve(archiveDir, entry) !== resolvedRetire,
  );
  if (foreign.length > 0) {
    const relativeDir = path.relative(consumerRoot, archiveDir).split(path.sep).join('/');
    throw new Error(
      `consumer-update-unowned-archives: ${relativeDir}/ holds files not owned by the receipt (${foreign.join(', ')}); remove or relocate them before migrating to npm`,
    );
  }
}

async function rewriteManifestVersion(input: {
  consumerRoot: string;
  file: string;
  targetVersion: string;
  defaultSection?: DependencySection;
}): Promise<{ file: string; relative: string; nextContent: string }> {
  await assertConsumerPath(input.consumerRoot, input.file, 'package manifest');
  const raw = await readBoundedRegularFile(input.file, MANIFEST_MAX_BYTES);
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainRecord(parsed)) {
    throw new Error(
      `consumer-update-manifest-invalid: ${input.file} is not a JSON object`,
    );
  }
  const sectionsPresent = DEPENDENCY_SECTIONS.filter((section) => {
    const group = parsed[section];
    return isPlainRecord(group) && DEVKIT_PACKAGE_NAME in group;
  });
  if (sectionsPresent.length > 1) {
    throw new Error(
      `consumer-update-manifest-invalid: ${input.file} declares ${DEVKIT_PACKAGE_NAME} in multiple sections (${sectionsPresent.join(', ')})`,
    );
  }
  const targetSection = sectionsPresent[0] ?? input.defaultSection;
  if (!targetSection) {
    throw new Error(
      `consumer-update-manifest-invalid: ${input.file} does not declare ${DEVKIT_PACKAGE_NAME}`,
    );
  }
  const existingGroup = parsed[targetSection];
  const nextGroup = isPlainRecord(existingGroup) ? { ...existingGroup } : {};
  nextGroup[DEVKIT_PACKAGE_NAME] = input.targetVersion;
  const nextManifest = { ...parsed, [targetSection]: nextGroup };
  return {
    file: input.file,
    relative: path.relative(input.consumerRoot, input.file).split(path.sep).join('/'),
    nextContent: updateManifestDependencySpec({
      text: raw,
      section: targetSection,
      name: DEVKIT_PACKAGE_NAME,
      spec: input.targetVersion,
      expected: nextManifest,
    }),
  };
}

/**
 * Resolve the consumer's current installation state and target public npm version, returning
 * the exact manifests, install roots, retired legacy files, and prior release pins.
 */
export async function buildNpmUpdatePlan(
  run: ConsumerUpdateRun,
  githubSource: GithubReleasesNodeUpdateSource,
  stateRoot?: string,
): Promise<ConsumerNpmPlan> {
  const { input, request } = run;
  const consumerRoot = await realpath(run.consumerRoot);
  run.consumerRoot = consumerRoot;

  const suiteIdentity = await readConsumerSuiteIdentity(consumerRoot);
  if (suiteIdentity.status === 'corrupt') {
    throw new Error(`Consumer update installation corrupt: ${suiteIdentity.detail}`);
  }
  if (suiteIdentity.status === 'unavailable') {
    throw new Error(`Consumer update installation unavailable: ${suiteIdentity.detail}`, {
      cause: suiteIdentity.cause,
    });
  }
  if (suiteIdentity.status === 'too-old') {
    throw new Error(
      `consumer-update-source-too-old: ${consumerRoot} uses an unsupported legacy ${CONSUMER_RECEIPT_PATH} layout`,
    );
  }

  let mode: ConsumerNpmPlan['mode'];
  let installedVersion: string | null = null;
  let manifestTargets: Array<{ file: string; defaultSection?: DependencySection }> = [];
  let retireReceiptPath: string | null = null;
  let retireArchivePath: string | null = null;
  const previousPins: string[] = [];

  if (suiteIdentity.status === 'installed') {
    mode = 'migrate-from-origin';
    installedVersion = suiteIdentity.version;
    const receiptRead = await readConsumerReceiptFile(consumerRoot);
    if (receiptRead.status !== 'ok') {
      throw new Error('Consumer update receipt became unreadable during planning');
    }
    const receipt = parseConsumerReceipt(receiptRead.value);
    const receiptFiles = receipt.packageFiles.map((relative) =>
      consumerPath(consumerRoot, relative, 'packageFile'),
    );
    const discovered = await discoverNpmDevkitDeclarations(consumerRoot);
    const extraFiles =
      discovered.status === 'declared'
        ? discovered.declarations.map((entry) => entry.file)
        : discovered.status === 'file-only'
          ? discovered.packageFiles.map((relative) =>
              path.resolve(consumerRoot, relative),
            )
          : [];
    const uniqueFiles = [...new Set([...receiptFiles, ...extraFiles])].sort();
    manifestTargets = uniqueFiles.map((file) => ({ file }));
    retireReceiptPath = path.join(consumerRoot, CONSUMER_RECEIPT_PATH);
    retireArchivePath = consumerPath(consumerRoot, receipt.archive, 'archive');
    await checkArchiveDirectoryOwnership(consumerRoot, retireArchivePath);
    const parsedRecord = z
      .object({
        sourceSha: z.string().optional(),
        suiteDigest: z.string().optional(),
        releaseDigest: z.string().optional(),
      })
      .safeParse(receipt.release);
    if (parsedRecord.success) {
      for (const value of [
        parsedRecord.data.sourceSha,
        parsedRecord.data.suiteDigest,
        parsedRecord.data.releaseDigest,
      ]) {
        if (value) previousPins.push(value);
      }
    }
  } else {
    const discovered = await discoverNpmDevkitDeclarations(consumerRoot);
    if (discovered.status === 'declared') {
      if (
        discovered.devDelivery !== undefined &&
        discovered.devDelivery.kind === 'dev' &&
        !request.check
      ) {
        throw new Error(
          `consumer-update-dev-delivery-active: temporary dev-delivery build (${discovered.devDelivery.version}, build ${discovered.devDelivery.shortHash}) is active; run dev:restore before running consumer-update`,
        );
      }
      mode = 'npm-update';
      const validated = validateDeclaredPins(discovered.declarations, {
        ...(discovered.devDelivery === undefined
          ? {}
          : { devDelivery: discovered.devDelivery }),
        ...(discovered.boundaryDevDeliveries === undefined
          ? {}
          : { boundaryDevDeliveries: discovered.boundaryDevDeliveries }),
      });
      installedVersion = discovered.devDelivery?.backedUpVersion ?? validated.version;
      manifestTargets = validated.absolutePackageFiles.map((file) => ({ file }));
      /* A preview is left the way it came: the npm version replaces its pin, and its receipt and archive go. */
      if (discovered.devDelivery?.kind === 'preview') {
        retireReceiptPath = path.join(consumerRoot, CONSUMER_PREVIEW_RECEIPT_REL);
        retireArchivePath = discovered.devDelivery.tarballAbsolutePath;
        await checkArchiveDirectoryOwnership(consumerRoot, retireArchivePath);
      }
    } else if (discovered.status === 'file-only') {
      mode = 'migrate-file-only';
      manifestTargets = discovered.packageFiles.map((relative) => ({
        file: path.resolve(consumerRoot, relative),
      }));
    } else {
      mode = 'first-install';
      const declaration = request.install
        ? await readConsumerInstallDeclaration(request.install)
        : defaultConsumerInstallDeclaration();
      manifestTargets = declaration.packages
        .filter((pkg) => pkg.name === DEVKIT_PACKAGE_NAME)
        .map((pkg) => ({
          file: consumerPath(consumerRoot, pkg.packageFile, 'packageFile'),
          defaultSection: pkg.section,
        }));
    }
  }

  /* A named version is read from its own signed release, as the latest is: the signature is what the install is bound to. */
  const head = await (input.readGithubHead ?? readGithubReleaseHead)({
    source: githubSource,
    ...(request.version ? { version: request.version } : {}),
    ...(stateRoot ? { stateRoot } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const targetVersion = head.version;
  const signedArchive: SignedNpmArchive = {
    version: head.version,
    archiveName: head.archiveName,
    sha256: head.archiveSha256,
  };

  if (
    installedVersion !== null &&
    compareSemanticVersions(targetVersion, installedVersion) < 0
  ) {
    throw new Error(
      `downgrade-refused: installed ${installedVersion}, target ${targetVersion} is older`,
    );
  }

  const manifestUpdates = await Promise.all(
    manifestTargets.map((target) =>
      rewriteManifestVersion({
        consumerRoot,
        file: target.file,
        targetVersion,
        ...(target.defaultSection ? { defaultSection: target.defaultSection } : {}),
      }),
    ),
  );
  const topology = await resolveConsumerInstallRoots(
    consumerRoot,
    manifestUpdates.map((entry) => entry.file),
  );
  const installRoots = orderInstallRootsDeepestFirst(topology.packageRoots.values());

  const committed = await committedReleasePins(consumerRoot);
  if (committed) {
    for (const pin of committed.pins) previousPins.push(pin.value);
  }

  return {
    mode,
    consumerRoot,
    installedVersion,
    targetVersion,
    signedArchive,
    manifestUpdates,
    installRoots,
    retireReceiptPath,
    retireArchivePath,
    previousPins: [...new Set(previousPins)],
  };
}
