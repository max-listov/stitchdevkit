import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';
import {
  CONSUMER_RECEIPT_PATH,
  DEVKIT_ARCHIVE_DIRECTORY,
  DEVKIT_TREE_IGNORED,
} from '../accountability/schemas.ts';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { committedReleasePins, pinReplacement } from '../committed-release.ts';
import { resolveConsumerInstallRoots } from '../consumer-install-roots.ts';
import { assertSuiteDependencies } from '../consumer-sdk-dependencies.ts';
import { assertConsumerSdkTopology } from '../consumer-sdk-topology.ts';
import { fileSha256, fileSha256OrNull } from '../file-sha256.ts';
import { isMissing } from '../fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import { readPackedRuntimeGraph } from '../packed-package.ts';
import type { ReleaseOriginEvidence } from '../release-origin-contract.ts';
import { shellQuote } from '../shell-quote.ts';
import type { ReleaseBinding } from '../signed-release-record.ts';
import {
  assertCurrentDevKitSuite,
  readSuiteManifest,
  verifyDevKitSuite,
} from '../suite.ts';
import {
  assertNoUndeclaredSdkImports,
  findUndeclaredSdkImports,
} from './application-imports.ts';
import { runConsumerMechanicalMigrations } from './mechanical-migrations.ts';
import type { ConsumerMechanicalMigration } from './mechanical-migrations-schema.ts';
import { prepareConsumerMigration } from './migration-input.ts';
import { assertConsumerPath } from './paths.ts';
import {
  alignManifests,
  declarationKey,
  undeclaredSuiteDeclarations,
  withAlignmentReport,
} from './plan-alignment.ts';
import { JsonObjectSchema } from './plan-json.ts';
import { planPassportMigration } from './plan-passport.ts';
import { parseConsumerReceipt } from './receipt-layout.ts';
import { type ConsumerUpdatePlan, ConsumerUpdatePlanSchema } from './schemas.ts';
import { signedRecordOf } from './signed-record.ts';

/** The shallowest package boundary that installs the DevKit package. */
function devkitBoundary(items: Array<{ name: string; packageFile: string }>): string {
  const boundary = items
    .filter((item) => item.name === DEVKIT_PACKAGE_NAME)
    .map((item) => path.dirname(item.packageFile))
    .sort((left, right) => left.length - right.length || left.localeCompare(right))[0];
  if (!boundary) {
    throw new Error(
      `Consumer suite declares no installed ${DEVKIT_PACKAGE_NAME} boundary`,
    );
  }
  return boundary;
}

export function consumerVerificationCommand(
  consumerRoot: string,
  items: Array<{ name: string; packageFile: string }>,
): string {
  const verificationEntrypoint = path.relative(
    consumerRoot,
    path.join(devkitBoundary(items), 'node_modules', '.bin', 'devkit'),
  );
  return `bun --no-install ${shellQuote(`./${verificationEntrypoint}`)} verify .`;
}

export async function createConsumerUpdatePlan(input: {
  consumerRoot: string;
  suiteManifestPath: string;
  releaseOrigin?: ReleaseOriginEvidence | null;
  /** The origin and key to verify the release by; the machine's own profile when absent. */
  binding?: Partial<ReleaseBinding>;
  /** Rewrite the manifests that disagree with the suite's pins; without it they are reported. */
  align?: boolean;
}): Promise<ConsumerUpdatePlan> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const suiteManifestPath = path.resolve(input.suiteManifestPath);
  const suiteRoot = path.dirname(suiteManifestPath);
  const suite = await readSuiteManifest(suiteManifestPath);
  assertCurrentDevKitSuite(suite);
  await verifyDevKitSuite(suiteManifestPath);
  const { dependencies: sdkDependencies, peers: sdkPeers } =
    await assertSuiteDependencies({
      suiteRoot,
      suite,
    });
  if (
    input.releaseOrigin?.kind === 'internal' &&
    (input.releaseOrigin.version !== suite.version ||
      input.releaseOrigin.sourceSha !== suite.sourceSha ||
      input.releaseOrigin.suiteDigest !== suite.suiteDigest)
  ) {
    throw new Error('Internal release origin evidence disagrees with the suite');
  }
  const signed = await signedRecordOf({ suite, binding: input.binding ?? {} });
  const signedDigest = z.string().parse(signed.raw.releaseDigest);
  const receiptPath = path.join(consumerRoot, CONSUMER_RECEIPT_PATH);
  await assertConsumerPath(consumerRoot, receiptPath, 'receiptPath');
  const receipt = parseConsumerReceipt(
    JSON.parse(await readBoundedRegularFile(receiptPath, 1_048_576)),
  );
  const targetDirectory = path.join(consumerRoot, DEVKIT_ARCHIVE_DIRECTORY);
  const {
    items,
    packageRaw,
    packageContents,
    packageFiles,
    targetArchive,
    previousVersions,
    previousSourceShas,
    previousDirectories,
    declaredOwnership,
    previousOwnedAssets,
    previousPins: workingPins,
  } = await prepareConsumerMigration({
    consumerRoot,
    receipt,
    suite,
    suiteRoot,
    targetDirectory,
  });

  const rootPackageFile = path.join(consumerRoot, 'package.json');
  const rootPackageContent =
    packageContents.get(rootPackageFile) ??
    (await readBoundedRegularFile(rootPackageFile, 1_048_576));
  JsonObjectSchema.parse(JSON.parse(rootPackageContent));
  const topology = await resolveConsumerInstallRoots(
    consumerRoot,
    items.map((item) => item.packageFile),
  );
  const installedItems = items.map((item) => {
    const root = topology.packageRoots.get(item.packageFile);
    if (!root) throw new Error(`Unresolved install boundary: ${item.packageFile}`);
    return { ...item, packageFile: path.join(root, 'package.json') };
  });
  const importScan = await findUndeclaredSdkImports({ consumerRoot, sdkDependencies });
  const alignment = await alignManifests({
    consumerRoot,
    manifestFiles: topology.manifests,
    boundaries: packageFiles,
    packageContents,
    packageRaw,
    pins: sdkDependencies,
    apply: input.align === true,
    undeclared: importScan.undeclared,
  });
  /*
   * The first refusal carries the whole report. A project meets overrides, a divergent declaration and
   * an import nobody declared together, and fixing the one a refusal names only to meet the next is the
   * loop the report exists to end.
   */
  try {
    await assertConsumerSdkTopology({
      consumerRoot,
      items,
      packageRoots: topology.packageRoots,
      packageContents: Object.fromEntries(packageContents),
      sdkDependencies,
      sdkPeers,
    });
    assertNoUndeclaredSdkImports(
      input.align === true ? { ...importScan, undeclared: [] } : importScan,
    );
  } catch (error) {
    throw withAlignmentReport(error, alignment);
  }
  const { passport, vocabulary } = await planPassportMigration({
    consumerRoot,
    packageContents,
    apply: input.align === true,
  });
  const mechanicalMigrations: ConsumerMechanicalMigration[] = [];
  if (passport !== null || vocabulary?.editable) {
    const reasons: string[] = [];
    if (passport !== null) reasons.push(`remove retired ${passport.removed}`);
    if (vocabulary?.editable) reasons.push(`declare ${vocabulary.declared}`);
    mechanicalMigrations.push({
      id: 'align-passport',
      status: 'planned',
      files: [PASSPORT_FILE],
      detail: reasons.join('; '),
    });
  }
  mechanicalMigrations.push(
    ...(await runConsumerMechanicalMigrations({
      consumerRoot,
      mode: 'dry-run',
      includePassport: false,
    })),
  );
  const undeclared = await undeclaredSuiteDeclarations({
    consumerRoot,
    declared: new Set(
      declaredOwnership.map((item) => declarationKey(item.packageFile, item.name)),
    ),
    declaredFiles: new Set(items.map((item) => item.packageFile)),
    dependencyNames: new Set([DEVKIT_PACKAGE_NAME]),
  });
  if (undeclared.length > 0) {
    throw new Error(
      `${undeclared.join(', ')} declare a suite package but are not in packageFiles. ` +
        'An install resolves the whole workspace, so a declaration this update does not ' +
        'rewrite keeps pointing at the archive the update replaces, and the install fails ' +
        'on it. Add them to packageFiles in the receipt, or remove the dependency there.',
    );
  }
  if (previousVersions.size !== 1 || previousSourceShas.size !== 1) {
    throw new Error('Consumer dependencies must share one previous suite identity');
  }
  await assertConsumerPath(consumerRoot, targetArchive, 'target archive');
  const archiveDigest = await fileSha256OrNull(targetArchive);
  const offered = suite.packages[0]?.sha256;
  if (archiveDigest !== null && archiveDigest !== offered)
    throw new Error(
      `Unowned target asset differs from the offered suite: ${targetArchive}`,
    );
  /* What the receipt owns and this update replaces: the archive of the release being left. */
  const retiredFiles = new Set<string>(previousOwnedAssets);
  retiredFiles.delete(targetArchive);
  for (const directory of previousDirectories) {
    // tolerates: a directory that is not there holds no foreign file; the archive path is checked on its own.
    const foreign = (await readdir(directory).catch(() => []))
      .map((name) => path.join(directory, name))
      .filter((file) => !retiredFiles.has(file) && file !== targetArchive);
    if (foreign.length > 0)
      throw new Error(
        `Unowned files in the DevKit vendor directory: ${foreign.sort().join(', ')}`,
      );
  }
  /*
   * The release the last commit holds is read as well: pins written for it stay pins while any
   * number of updates sit uncommitted over it, and a second update names the same pin as the first.
   */
  const committed = await committedReleasePins(consumerRoot);
  const offeredArchive = suite.packages[0]?.sha256 ?? '';
  /*
   * A pin that names the release being installed is current, whichever receipt it came from: an
   * update repeated over an applied one reads the installed release's digests as the previous
   * ones, and reporting the pin a project wrote for the right release as stale sends it in a circle.
   */
  const previousPins = workingPins.filter((pin) => !signed.ownDigests.has(pin.from));
  if (committed !== null && committed.releaseDigest !== signedDigest)
    for (const pin of committed.pins)
      if (
        !signed.ownDigests.has(pin.value) &&
        !previousPins.some((known) => known.from === pin.value)
      )
        previousPins.push({
          from: pin.value,
          to: pinReplacement(pin, {
            sourceSha: suite.sourceSha,
            suiteDigest: suite.suiteDigest,
            archiveSha256: offeredArchive,
          }),
        });
  const gitignorePath = path.join(consumerRoot, '.gitignore');
  const gitignoreBefore =
    (await readBoundedRegularFileOrNull(gitignorePath, 1_048_576)) ?? '';
  const ignored = DEVKIT_TREE_IGNORED.reduce(ignoreLine, gitignoreBefore);
  if (ignored !== gitignoreBefore) packageContents.set(gitignorePath, ignored);
  const suiteManifest = {
    source: suiteManifestPath,
    expectedSha256: await fileSha256(suiteManifestPath),
  };

  const controlledInputs = [
    ...topology.manifests,
    ...topology.roots.map((root) => path.join(root, 'bun.lock')),
    ...topology.roots.map((root) => path.join(root, 'bunfig.toml')),
    receiptPath,
    gitignorePath,
    path.join(consumerRoot, PASSPORT_FILE),
    ...retiredFiles,
    ...packageRaw.keys(),
    targetArchive,
  ];
  const preconditions = Object.fromEntries(
    await Promise.all(
      [...new Set(controlledInputs)].map(async (file) => [
        file,
        await fileSha256OrNull(file),
      ]),
    ),
  );
  return ConsumerUpdatePlanSchema.parse({
    consumerRoot,
    receiptPath,
    version: suite.version,
    previousIdentity: {
      versions: [...previousVersions].sort(),
      sourceShas: [...previousSourceShas].sort(),
    },
    nextIdentity: {
      version: suite.version,
      sourceSha: suite.sourceSha,
      suiteDigest: suite.suiteDigest,
    },
    releaseOrigin: input.releaseOrigin ?? null,
    verificationCommand: consumerVerificationCommand(consumerRoot, installedItems),
    qualityPluginsCommand: await qualityPluginsCommandIn(consumerRoot),
    suiteManifest,
    release: signed.raw,
    publicKeyPem: signed.publicKeyPem,
    retiredFiles: [...retiredFiles].sort(),
    previousPins,
    alignment,
    passport,
    vocabulary,
    mechanicalMigrations,
    items,
    packageContents: Object.fromEntries(packageContents),
    receiptContent: `${JSON.stringify(
      {
        schemaVersion: 6,
        release: signed.raw,
        archive: path.relative(consumerRoot, targetArchive).replaceAll('\\', '/'),
        packageFiles,
        runtimeGraphDigest: await readPackedRuntimeGraph(
          path.join(suiteRoot, suite.packages[0]?.archive ?? ''),
        ),
      },
      null,
      2,
    )}\n`,
    installRoots: topology.roots,
    preconditions,
  });
}

/** `.gitignore` text with the line present, as a line of its own and nothing else changed. */
export function ignoreLine(text: string, line: string): string {
  const lines = text.split('\n').map((entry) => entry.trim());
  if (lines.includes(line) || lines.includes(`${line}/`) || lines.includes(`/${line}`))
    return text;
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${separator}${line}/\n`;
}

/**
 * The command that regenerates the rules which depend on the project, or null when the project
 * keeps none.
 *
 * The rules that depend on the project's boundaries ship in the suite and are written into the tree
 * by a separate command, so an update moves one and leaves the other: the linter keeps running the
 * previous version's rules, and every check agrees because each of them compares the project
 * against itself. The command is the suite's own, run on the installed binary: a project's script
 * name for it is theirs, and a project that has dropped the script still needs the files moved.
 */
export async function qualityPluginsCommandIn(
  consumerRoot: string,
): Promise<string | null> {
  const present = await stat(path.join(consumerRoot, '.devkit/plugins')).then(
    (entry) => entry.isDirectory(),
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
  return present
    ? "bun --no-install './node_modules/.bin/devkit' quality plugins .devkit/plugins"
    : null;
}
