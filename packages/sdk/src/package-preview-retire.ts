import { rm } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { isCatalogSpec } from './bun-catalog.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import {
  formatInstallError,
  MANIFEST_MAX_BYTES,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import {
  archiveFromSpec,
  assertConsumerPath,
  consumerPath,
} from './consumer-update/paths.ts';
import { restoreFilesOnFailure } from './file-rollback.ts';
import { lstatOrNull } from './fs-presence.ts';
import {
  cleanupLegacyFormsForPackage,
  removeEmptyDir,
  stripLegacyTrialCatalogEntry,
} from './legacy-consumer-cleanup.ts';
import {
  hasEmptyOrInvalidLegacyTrialCatalog,
  hasLegacyTrialCatalogEntry,
  isAnyPreviewArchiveSpec,
  isLegacyPackageSpec,
  readLegacyOriginalPins,
} from './legacy-consumer-forms.ts';
import { inspectLegacyConsumerForms } from './legacy-consumer-inspect.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  declarationsOf,
  installPreviewedConsumer,
  readPackagePreviewReceipt,
  setDeclaredSpec,
  skippedDeclarationsOf,
} from './package-preview.ts';
import {
  canonicalPreviewArchiveRel,
  type PackagePreviewReceipt,
  packagePreviewSlug,
  receiptFile,
} from './package-preview-contract.ts';
import {
  consumerManifests,
  installRootsFor,
  unpinOverrideMatching,
} from './package-preview-pins.ts';
import {
  applyCatalogMove,
  type CatalogMove,
  planCatalogMove,
} from './package-preview-retire-catalog.ts';
import { type PreviewedRules, rebuildPreviewedRules } from './package-preview-rules.ts';
import { writeProjectFile } from './project-file.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

/**
 * What each manifest pointing at the archive returns to, and the catalog entries that move. With a
 * version, a manifest that held `catalog:` before the preview keeps taking it from the catalog, and
 * the catalog entry takes the version instead; every other manifest takes the version itself.
 */
async function resolveRetireSpecs(input: {
  root: string;
  name: string;
  version: string | null;
  before: Readonly<Record<string, string>> | undefined;
  pointing: ReadonlyArray<{ file: string }>;
  reasonWhenMissing: string;
}): Promise<{ specs: Map<string, string>; catalogMoves: CatalogMove[] }> {
  const specs = new Map<string, string>();
  const catalogSpecs: Array<{ file: string; spec: string }> = [];
  for (const one of input.pointing) {
    const rel = relativePosix(input.root, one.file);
    const saved = input.before?.[rel];
    if (input.version !== null) {
      if (isCatalogSpec(saved)) catalogSpecs.push({ file: one.file, spec: saved });
      specs.set(one.file, isCatalogSpec(saved) ? saved : input.version);
      continue;
    }
    if (saved === undefined) {
      throw new Error(
        `package-preview-retire-version-required: ${rel} has no saved spec for ${input.name} (${input.reasonWhenMissing}); name the npm version with --version`,
      );
    }
    specs.set(one.file, saved);
  }
  const catalogMoves: CatalogMove[] = [];
  if (input.version === null || catalogSpecs.length === 0) return { specs, catalogMoves };
  /* A manifest takes `catalog:` from the root of its own install boundary. */
  const { packageRoots } = await installRootsFor(input.root);
  for (const { file, spec } of catalogSpecs) {
    const boundary = packageRoots.get(file) ?? input.root;
    const move = await planCatalogMove({
      root: input.root,
      catalogFile: path.join(boundary, 'package.json'),
      name: input.name,
      spec,
      version: input.version,
    });
    const key = (one: CatalogMove) => `${one.file}\0${one.propertyPath.join('.')}`;
    if (!catalogMoves.some((one) => key(one) === key(move))) catalogMoves.push(move);
  }
  return { specs, catalogMoves };
}

interface RetiredPreview {
  readonly status: 'dry-run' | 'retired';
  readonly manifests: string[];
  readonly pinned: string;
  /** Manifests that declare the package and that nothing installs: left as they are. */
  readonly skipped: string[];
}

async function assertRegularOrAbsentBeforeRemove(
  root: string,
  file: string,
  label: string,
): Promise<boolean> {
  await assertConsumerPath(root, file, label);
  const stat = await lstatOrNull(file);
  if (stat === null) return false;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`package-preview-unsafe-path: ${label} must be a regular file`);
  }
  return true;
}

async function findCatalogManifests(
  root: string,
  name: string,
  allManifests: readonly string[],
): Promise<{ withEntry: string[]; withEmptyOrInvalid: string[] }> {
  const withEntry: string[] = [];
  const withEmptyOrInvalid: string[] = [];
  for (const file of allManifests) {
    await assertConsumerPath(root, file, 'consumer manifest');
    const text = await readBoundedRegularFileOrNull(file, MANIFEST_MAX_BYTES);
    if (text === null) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // tolerates: malformed sibling manifest is handled elsewhere and does not crash catalog scan.
      continue;
    }
    if (hasLegacyTrialCatalogEntry(raw, name)) withEntry.push(file);
    if (hasEmptyOrInvalidLegacyTrialCatalog(raw)) withEmptyOrInvalid.push(file);
  }
  return { withEntry, withEmptyOrInvalid };
}

async function retireLegacyPackageForm(input: {
  root: string;
  name: string;
  version: string | null;
  confirm: boolean;
  corruptReceiptPath?: string;
  install?: (root: string, files: readonly string[]) => Promise<void>;
}): Promise<RetiredPreview> {
  const { root, name, version, corruptReceiptPath } = input;
  const slug = packagePreviewSlug(name);
  const allManifests = await consumerManifests(root);
  const declarations = await declarationsOf(root, name);
  const skipped = await skippedDeclarationsOf(root, name);
  const allowCanonicalPreview =
    name === DEVKIT_PACKAGE_NAME || corruptReceiptPath !== undefined;
  const isLegacyOrUnreceipted = (spec: string) =>
    isLegacyPackageSpec(spec, name) ||
    (allowCanonicalPreview && isAnyPreviewArchiveSpec(spec, slug));
  const pointing = declarations.filter((one) => isLegacyOrUnreceipted(one.spec));
  const legacy = await readLegacyOriginalPins(
    root,
    name,
    declarations.map((one) => one.file),
  );
  const catalogs = await findCatalogManifests(root, name, allManifests);
  const { roots: allRoots } = await installRootsFor(root);
  const overridePins: string[] = [];
  for (const installRoot of allRoots) {
    const file = path.join(installRoot, 'package.json');
    if (
      await unpinOverrideMatching(file, name, isLegacyOrUnreceipted, false, 'overrides')
    )
      overridePins.push(file);
  }
  const resolutionPins: string[] = [];
  for (const file of allManifests) {
    if (
      await unpinOverrideMatching(file, name, isLegacyOrUnreceipted, false, 'resolutions')
    )
      resolutionPins.push(file);
  }
  const hasFinding =
    corruptReceiptPath !== undefined ||
    legacy.hasLegacy ||
    pointing.length > 0 ||
    catalogs.withEntry.length > 0 ||
    overridePins.length > 0 ||
    resolutionPins.length > 0 ||
    (await inspectLegacyConsumerForms(root)).some(
      (finding) => finding.packageName === name,
    );
  if (!hasFinding) {
    throw new Error(`package-preview-absent: ${root} holds no preview of ${name}`);
  }
  if (
    version !== null &&
    legacy.npmVersion !== null &&
    Bun.semver.order(version, legacy.npmVersion) < 0
  ) {
    throw new Error(
      `package-preview-retire-downgrade: ${name} ${version} is below ${legacy.npmVersion}, the npm version before the preview`,
    );
  }
  const { specs: nextSpecs, catalogMoves } = await resolveRetireSpecs({
    root,
    name,
    version,
    before: legacy.declaredSpecs,
    pointing,
    reasonWhenMissing:
      corruptReceiptPath !== undefined
        ? 'the preview receipt could not be read'
        : 'the legacy trial or delivery receipt did not retain every original spec',
  });
  const catalogFiles = [
    ...new Set([...catalogs.withEntry, ...catalogs.withEmptyOrInvalid]),
  ];
  const files = [
    ...new Set([
      ...pointing.map((one) => one.file),
      ...overridePins,
      ...resolutionPins,
      ...catalogFiles,
      ...catalogMoves.map((move) => move.file),
    ]),
  ];
  const manifests = files.map((file) => relativePosix(root, file)).sort();
  const pinned = version ?? 'the specs it replaced';
  if (!input.confirm) return { status: 'dry-run', manifests, pinned, skipped };

  const targetRoots =
    files.length > 0 ? (await resolveConsumerInstallRoots(root, files)).roots : [];
  if (files.length > 0) {
    const rollbackTargets = [
      ...files,
      ...targetRoots.map((dir) => path.join(dir, 'bun.lock')),
    ];
    await restoreFilesOnFailure(rollbackTargets, async () => {
      for (const one of pointing) {
        const spec = nextSpecs.get(one.file);
        if (spec !== undefined) await setDeclaredSpec(root, one.file, name, spec);
      }
      for (const file of catalogFiles) {
        const current = await readBoundedRegularFileOrNull(file, MANIFEST_MAX_BYTES);
        if (current === null) continue;
        const stripped = stripLegacyTrialCatalogEntry(current, name);
        if (stripped !== null) await writeProjectFile(file, stripped);
      }
      for (const move of catalogMoves) await applyCatalogMove(move);
      for (const file of overridePins) {
        await unpinOverrideMatching(file, name, isLegacyOrUnreceipted, true, 'overrides');
      }
      for (const file of resolutionPins) {
        await unpinOverrideMatching(
          file,
          name,
          isLegacyOrUnreceipted,
          true,
          'resolutions',
        );
      }
      if (input.install) await input.install(root, files);
      else await installPreviewedConsumer(root, files, targetRoots);
    });
  }
  let removedAny = false;
  if (allowCanonicalPreview) {
    for (const one of pointing) {
      if (!isAnyPreviewArchiveSpec(one.spec, slug)) continue;
      const archive = archiveFromSpec(one.file, one.spec);
      if (archive === null) continue;
      if (
        await assertRegularOrAbsentBeforeRemove(root, archive, 'legacy preview archive')
      ) {
        await rm(archive, { force: true });
        await removeEmptyDir(path.dirname(archive));
        removedAny = true;
      }
    }
  }
  if (corruptReceiptPath !== undefined) {
    if (
      await assertRegularOrAbsentBeforeRemove(
        root,
        corruptReceiptPath,
        'corrupt preview receipt',
      )
    ) {
      await rm(corruptReceiptPath, { force: true });
      removedAny = true;
    }
  }
  if (
    await cleanupLegacyFormsForPackage(root, name, { removeLegacyPreviewArchive: true })
  ) {
    removedAny = true;
  }
  const remaining = (await inspectLegacyConsumerForms(root)).filter(
    (finding) => finding.packageName === name,
  );
  if (remaining.length > 0 || (files.length === 0 && !removedAny)) {
    const detail =
      remaining.length > 0
        ? remaining.map((f) => `${f.location} (${f.migrationCommand})`).join('; ')
        : `no removable ${name} preview or legacy artifact was found`;
    throw new Error(`package-preview-retire-incomplete: ${detail}`);
  }
  return { status: 'retired', manifests, pinned, skipped };
}

interface RetirePreviewInput {
  consumerRoot: string;
  name: string;
  version?: string;
  confirm: boolean;
  /** Installs the consumer after the manifests change; `bun install` per boundary by default. */
  install?: (root: string, files: readonly string[]) => Promise<void>;
}

/**
 * Take a previewed package (or a retired legacy trial/delivery form of one) back to npm: every
 * manifest pointing at the archive pins `version`, or without one the spec it held before the
 * preview, and the archive and its receipt go only after installation succeeds. The linter rules of
 * the project are written again when the package is DevKit.
 */
export async function retirePackagePreview(
  input: RetirePreviewInput,
): Promise<RetiredPreview & { readonly rules: PreviewedRules | null }> {
  const retired = await retirePreviewForm(input);
  return {
    ...retired,
    rules:
      retired.status === 'retired'
        ? await rebuildPreviewedRules(path.resolve(input.consumerRoot), input.name)
        : null,
  };
}

async function retirePreviewForm(input: RetirePreviewInput): Promise<RetiredPreview> {
  const root = path.resolve(input.consumerRoot);
  const version =
    input.version === undefined ? null : SemanticVersionSchema.parse(input.version);
  const receiptPath = receiptFile(root, input.name);
  let receipt: PackagePreviewReceipt | null;
  try {
    receipt = await readPackagePreviewReceipt(root, input.name);
  } catch (error) {
    const rel = relativePosix(root, receiptPath);
    const stat = await lstatOrNull(receiptPath);
    if (stat !== null && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new Error(`package-preview-unsafe-path: ${rel} must be a regular file`, {
        cause: error,
      });
    }
    if (version === null) {
      throw new Error(
        `package-preview-receipt-invalid: ${rel} cannot be read (${formatInstallError(error)}); pass --version <version> to retire it or run devkit preview add <package-dir | archive.tgz> --confirm`,
        { cause: error },
      );
    }
    return retireLegacyPackageForm({
      root,
      name: input.name,
      version,
      confirm: input.confirm,
      corruptReceiptPath: receiptPath,
      ...(input.install === undefined ? {} : { install: input.install }),
    });
  }
  if (receipt === null) {
    return retireLegacyPackageForm({
      root,
      name: input.name,
      version,
      confirm: input.confirm,
      ...(input.install === undefined ? {} : { install: input.install }),
    });
  }
  if (receipt.name !== input.name) {
    throw new Error(
      `package-preview-receipt-invalid: receipt names ${receipt.name}, not ${input.name}`,
    );
  }
  const expectedArchive = canonicalPreviewArchiveRel(input.name, receipt.sha256);
  if (receipt.archive !== expectedArchive) {
    throw new Error(
      `package-preview-receipt-invalid: receipt archive "${receipt.archive}" is not canonical "${expectedArchive}"`,
    );
  }
  const archive = consumerPath(root, receipt.archive, 'preview archive');
  await assertConsumerPath(root, archive, 'preview archive');
  await assertConsumerPath(root, receiptPath, 'preview receipt');

  if (
    version !== null &&
    receipt.npmVersion !== null &&
    Bun.semver.order(version, receipt.npmVersion) < 0
  ) {
    throw new Error(
      `package-preview-retire-downgrade: ${input.name} ${version} is below ${receipt.npmVersion}, the npm version before the preview`,
    );
  }
  const skipped = await skippedDeclarationsOf(root, input.name);
  const pointing = (await declarationsOf(root, input.name)).filter(
    (one) => archiveFromSpec(one.file, one.spec) === archive,
  );
  const { specs: nextSpecs, catalogMoves } = await resolveRetireSpecs({
    root,
    name: input.name,
    version,
    before: receipt.declaredSpecs,
    pointing,
    reasonWhenMissing: 'the receipt did not keep the specs it replaced',
  });
  const { roots: allRoots } = await installRootsFor(root);
  const pins: string[] = [];
  for (const installRoot of allRoots) {
    const file = path.join(installRoot, 'package.json');
    if (
      await unpinOverrideMatching(
        file,
        input.name,
        (spec) => archiveFromSpec(file, spec) === archive,
        false,
      )
    ) {
      pins.push(file);
    }
  }
  const files = [
    ...new Set([
      ...pointing.map((one) => one.file),
      ...pins,
      ...catalogMoves.map((move) => move.file),
    ]),
  ];
  const manifests = files.map((file) => relativePosix(root, file)).sort();
  const pinned = version ?? 'the specs it replaced';
  if (!input.confirm) return { status: 'dry-run', manifests, pinned, skipped };

  const targetRoots =
    files.length > 0 ? (await resolveConsumerInstallRoots(root, files)).roots : [];
  if (files.length > 0) {
    const rollbackTargets = [
      ...files,
      ...targetRoots.map((dir) => path.join(dir, 'bun.lock')),
    ];
    await restoreFilesOnFailure(rollbackTargets, async () => {
      for (const one of pointing) {
        const spec = nextSpecs.get(one.file);
        if (spec !== undefined) await setDeclaredSpec(root, one.file, input.name, spec);
      }
      for (const file of pins) {
        await unpinOverrideMatching(
          file,
          input.name,
          (spec) => archiveFromSpec(file, spec) === archive,
          true,
        );
      }
      for (const move of catalogMoves) await applyCatalogMove(move);
      if (input.install) await input.install(root, files);
      else await installPreviewedConsumer(root, files, targetRoots);
    });
  }
  if (await assertRegularOrAbsentBeforeRemove(root, archive, 'preview archive')) {
    await rm(archive, { force: true });
    await removeEmptyDir(path.dirname(archive));
  }
  if (await assertRegularOrAbsentBeforeRemove(root, receiptPath, 'preview receipt')) {
    await rm(receiptPath, { force: true });
  }
  await cleanupLegacyFormsForPackage(root, input.name);
  return { status: 'retired', manifests, pinned, skipped };
}
