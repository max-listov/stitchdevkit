import path from 'node:path';
import { z } from 'zod';
import type { ConsumerReceipt } from '../accountability/schemas.ts';
import { readBoundedRegularFile } from '../bounded-file.ts';
import { receiptRelease } from '../installed-release.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import type { DevKitSuiteManifest } from '../suite.ts';
import { updateManifestDependencySpec } from './manifest-edit.ts';
import { archiveFromSpec, assertConsumerPath, consumerPath, fileSpec } from './paths.ts';
import {
  type DependencySection,
  PackageSectionsSchema,
  type UpdateItem,
} from './schemas.ts';

const SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const ObjectSchema = z.record(z.string(), z.unknown());

function location(
  raw: Record<string, unknown>,
  name: string,
): { section: DependencySection; spec: string } {
  const sections = PackageSectionsSchema.parse(raw);
  const matches = SECTIONS.flatMap((section) => {
    const spec = sections[section]?.[name];
    return spec === undefined ? [] : [{ section, spec }];
  });
  const match = matches[0];
  if (matches.length !== 1 || !match)
    throw new Error(`${name} must occur in exactly one dependency section`);
  return match;
}

/** What the receipt a consumer has today says is installed. */
interface PreviousDependency {
  name: string;
  packageFiles: string[];
  archive: string;
  /** Every file the receipt owns for this dependency and an update deletes. */
  ownedAssets: string[];
  version: string;
  sourceSha: string;
  directory: string;
}

interface PreviousState {
  dependencies: PreviousDependency[];
  /** Digests of the previous release that a project may still pin, each with what replaces it. */
  pins: Array<{ from: string; to: string | null }>;
}

/** The release the receipt records, with the digests a project may have copied from it. */
async function readPreviousState(input: {
  consumerRoot: string;
  receipt: ConsumerReceipt;
  suite: DevKitSuiteManifest;
}): Promise<PreviousState> {
  const { receipt, consumerRoot } = input;
  const target = input.suite.packages[0];
  const record = receiptRelease(receipt);
  const archive = consumerPath(consumerRoot, receipt.archive, 'archive');
  await assertConsumerPath(consumerRoot, archive, 'archive');
  return {
    dependencies: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFiles: receipt.packageFiles,
        archive,
        ownedAssets: [archive],
        version: record.version,
        sourceSha: record.sourceSha,
        directory: path.dirname(archive),
      },
    ],
    pins: [
      { from: record.sourceSha, to: input.suite.sourceSha },
      { from: record.suiteDigest, to: input.suite.suiteDigest },
      { from: record.releaseDigest, to: null },
      ...record.suiteAssets.map((asset) => ({
        from: asset.sha256,
        to: asset.name.endsWith('.tgz') ? (target?.sha256 ?? null) : null,
      })),
    ],
  };
}

export async function prepareConsumerMigration(input: {
  consumerRoot: string;
  receipt: ConsumerReceipt;
  suite: DevKitSuiteManifest;
  suiteRoot: string;
  /** Where the archive is installed: outside git, restored from the machine's origin. */
  targetDirectory: string;
}) {
  const previous = await readPreviousState(input);
  const declarations = new Map<
    string,
    Map<string, { section: DependencySection; spec: string }>
  >();
  const packageRaw = new Map<string, Record<string, unknown>>();
  const packageContents = new Map<string, string>();
  const previousVersions = new Set<string>();
  const previousSourceShas = new Set<string>();
  const previousDirectories = new Set<string>();
  const declaredOwnership: Array<{ name: string; packageFile: string }> = [];
  for (const dependency of previous.dependencies) {
    const { name, archive } = dependency;
    previousVersions.add(dependency.version);
    previousSourceShas.add(dependency.sourceSha);
    previousDirectories.add(dependency.directory);
    const seen = new Set<string>();
    for (const relative of dependency.packageFiles) {
      const packageFile = consumerPath(
        input.consumerRoot,
        relative,
        `${name}.packageFiles`,
      );
      await assertConsumerPath(input.consumerRoot, packageFile, `${name}.packageFiles`);
      if (seen.has(packageFile))
        throw new Error(`Duplicate receipt ownership: ${name} in ${packageFile}`);
      seen.add(packageFile);
      if (path.basename(packageFile) !== 'package.json')
        throw new Error(`Receipt does not name a package manifest: ${packageFile}`);
      let raw = packageRaw.get(packageFile);
      if (!raw) {
        const text = await readBoundedRegularFile(packageFile, 1_048_576);
        raw = ObjectSchema.parse(JSON.parse(text));
        packageRaw.set(packageFile, raw);
        packageContents.set(packageFile, text);
      }
      const owned = location(raw, name);
      if (archiveFromSpec(packageFile, owned.spec) !== archive)
        throw new Error(
          `${name} declaration does not point to its receipt-owned archive: ${packageFile}`,
        );
      const declarationsHere = declarations.get(packageFile) ?? new Map();
      declarationsHere.set(name, owned);
      declarations.set(packageFile, declarationsHere);
      declaredOwnership.push({ name, packageFile });
    }
  }
  if (previousVersions.size !== 1 || previousSourceShas.size !== 1)
    throw new Error('Consumer dependencies must share one previous suite identity');
  const previousCore = previous.dependencies[0];
  const target = input.suite.packages[0];
  if (
    !previousCore ||
    !target ||
    input.suite.packages.length !== 1 ||
    target.name !== DEVKIT_PACKAGE_NAME
  )
    throw new Error('Current DevKit supply requires exactly one DevKit package');
  const targetArchive = path.join(input.targetDirectory, target.archive);
  const items: UpdateItem[] = [];
  for (const [packageFile, owned] of declarations) {
    let raw = packageRaw.get(packageFile);
    let text = packageContents.get(packageFile);
    if (!raw || text === undefined)
      throw new Error(`Unavailable owned manifest: ${packageFile}`);
    const core = owned.get(DEVKIT_PACKAGE_NAME);
    const sections = PackageSectionsSchema.parse(raw);
    if (
      !core &&
      SECTIONS.some((key) => sections[key]?.[DEVKIT_PACKAGE_NAME] !== undefined)
    )
      throw new Error(`Unowned ${DEVKIT_PACKAGE_NAME} declaration: ${packageFile}`);
    const inherited = new Set([...owned.values()].map((entry) => entry.section));
    const section = inherited.has('dependencies')
      ? 'dependencies'
      : (core?.section ??
        (inherited.size === 1 ? inherited.values().next().value : undefined));
    if (!section) throw new Error(`Ambiguous DevKit dependency section: ${packageFile}`);
    const nextSpec = fileSpec(packageFile, targetArchive);
    const expected = {
      ...raw,
      [section]: { ...sections[section], [DEVKIT_PACKAGE_NAME]: nextSpec },
    };
    text = updateManifestDependencySpec({
      text,
      section,
      name: DEVKIT_PACKAGE_NAME,
      spec: nextSpec,
      expected,
    });
    raw = ObjectSchema.parse(expected);
    packageRaw.set(packageFile, raw);
    packageContents.set(packageFile, text);
    items.push({
      name: target.name,
      packageFile,
      section,
      previousSpec: core?.spec ?? null,
      nextSpec,
      sourceArchive: path.join(input.suiteRoot, target.archive),
      expectedSha256: target.sha256,
      expectedSourceSha: input.suite.sourceSha,
      expectedVersion: input.suite.version,
      targetArchive,
    });
  }
  return {
    items,
    packageRaw,
    packageContents,
    packageFiles: [...declarations.keys()]
      .map((file) => path.relative(input.consumerRoot, file).replaceAll('\\', '/'))
      .sort(),
    targetArchive,
    previousVersions,
    previousSourceShas,
    previousDirectories,
    declaredOwnership,
    previousOwnedAssets: previous.dependencies.flatMap((entry) => entry.ownedAssets),
    previousPins: previous.pins,
  };
}
