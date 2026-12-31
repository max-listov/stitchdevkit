import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  isPlainRecord,
  MANIFEST_MAX_BYTES,
  relativePosix,
} from './consumer-manifest-discovery.ts';
import { assertConsumerPath, consumerPath, fileSpec } from './consumer-update/paths.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { restoreFilesOnFailure } from './file-rollback.ts';
import { lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import {
  cleanupLegacyFormsForPackage,
  stripLegacyTrialCatalogEntry,
} from './legacy-consumer-cleanup.ts';
import {
  hasEmptyOrInvalidLegacyTrialCatalog,
  hasLegacyTrialCatalogEntry,
  isAnyPreviewArchiveSpec,
  isLegacyPackageSpec,
  readLegacyOriginalPins,
} from './legacy-consumer-forms.ts';
import {
  isPackageArchivePath,
  PackageIdentitySchema,
  readPackageArchive,
} from './package-archive.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  declarationsOf,
  inspectPackagePreviews,
  installPreviewedConsumer,
  type PackPackageTree,
  packageTreeSource,
  packPackageTree,
  readPackagePreviewReceipt,
  runPreviewCommand,
  setDeclaredSpec,
  skippedDeclarationsOf,
} from './package-preview.ts';
import {
  canonicalPreviewArchiveRel,
  PACKAGE_PREVIEW_DIR_REL,
  PACKAGE_PREVIEW_SCHEMA,
  type PackagePreviewReceipt,
  PackagePreviewReceiptSchema,
  packagePreviewSlug,
  receiptFile,
  VENDOR_DIR_REL,
} from './package-preview-contract.ts';
import { inspectPreviewNativeAssets } from './package-preview-native-assets.ts';
import {
  consumerManifests,
  foreignOverrides,
  installRootsFor,
  installRootsWithStrayCopies,
  pinOverride,
  rootsResolving,
  strayCopiesOf,
  unreadableLocksOf,
} from './package-preview-pins.ts';
import { type PreviewedRules, rebuildPreviewedRules } from './package-preview-rules.ts';
import { writeProjectFile } from './project-file.ts';
import { withRunScratch } from './run-scratch.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

const WORKSPACE_ROOT_NAME = 'stitchdevkit-workspace';

/** The archive a preview writes, with the identity its manifest declares and where it came from. */
interface PreviewArchive {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly source: PackagePreviewReceipt['source'];
}

async function packDevkitSourceTree(
  packageRoot: string,
  destination: string,
): Promise<void> {
  const packageCli = path.join(packageRoot, 'src/package-cli.ts');
  const cliStat = await lstatOrNull(packageCli);
  if (cliStat === null || cliStat.isSymbolicLink() || !cliStat.isFile()) {
    throw new Error(
      `package-preview-devkit-source-invalid: ${packageRoot} is not a StitchDevKit source package (expected src/package-cli.ts); pass <stitchdevkit>/packages/sdk or a packed .tgz archive`,
    );
  }
  /* Run the target checkout's own packer via Bun so compiled binaries and older CLIs pack it cleanly without version skew or cache reuse. */
  await runPreviewCommand(
    ['bun', '--no-env-file', packageCli, '--review-tree', '--no-cache', destination],
    packageRoot,
    'pack stitchdevkit preview',
    { DEVKIT_LIBRARY_BUILD_CACHE: undefined },
  );
}

/**
 * The archive of a package tree packed here, or an archive its owner handed over (a `.tgz` checked
 * against `sha256` before anything reads it). `stitchdevkit` directories invoke the target
 * checkout's own `src/package-cli.ts --review-tree --no-cache` subprocess when no `pack` hook is given.
 */
async function previewArchive(input: {
  source: string;
  scratch: string;
  sha256?: string;
  pack?: PackPackageTree;
  treeSource?: PackagePreviewReceipt['source'];
}): Promise<PreviewArchive> {
  if (isPackageArchivePath(input.source)) {
    const read = await readPackageArchive({
      archivePath: input.source,
      scratch: input.scratch,
      ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
      refusal: 'package-preview',
    });
    return {
      ...read,
      path: input.source,
      source: input.treeSource ?? { kind: 'archive' },
    };
  }
  const rawManifest: unknown = JSON.parse(
    await readFile(path.join(input.source, 'package.json'), 'utf8'),
  );
  if (isPlainRecord(rawManifest) && rawManifest.name === WORKSPACE_ROOT_NAME) {
    throw new Error(
      `package-preview-devkit-workspace: pass ${path.join(input.source, 'packages/sdk')} instead of the repository root`,
    );
  }
  const identity = PackageIdentitySchema.parse(rawManifest);
  const pack: PackPackageTree | undefined =
    input.pack ??
    (identity.name === DEVKIT_PACKAGE_NAME ? packDevkitSourceTree : undefined);
  const packed = await packPackageTree(input.source, input.scratch, pack);
  const bytes = new Uint8Array(await readFile(packed));
  const sha256 = sha256Hex(bytes);
  if (input.sha256 !== undefined && input.sha256 !== sha256)
    throw new Error(
      `package-preview-archive-mismatch: ${input.source} packed to SHA-256 ${sha256}, not the ${input.sha256} named`,
    );
  return {
    bytes,
    sha256,
    ...identity,
    path: packed,
    source: input.treeSource ?? (await packageTreeSource(input.source)),
  };
}

async function readPreviousReceiptSafely(
  root: string,
  name: string,
): Promise<PackagePreviewReceipt | null> {
  let receipt: PackagePreviewReceipt | null;
  try {
    receipt = await readPackagePreviewReceipt(root, name);
  } catch {
    // tolerates: a corrupted or unreadable existing receipt can be repaired by running preview add again.
    return null;
  }
  if (receipt !== null && receipt.name !== name) {
    throw new Error(
      `package-preview-slug-collision: ${PACKAGE_PREVIEW_DIR_REL}/${packagePreviewSlug(name)}.json belongs to ${receipt.name}, not ${name}`,
    );
  }
  return receipt;
}

function isOriginalSpec(spec: string, name: string, slug: string): boolean {
  return !isLegacyPackageSpec(spec, name) && !isAnyPreviewArchiveSpec(spec, slug);
}

function computeOriginMetadata(input: {
  root: string;
  name: string;
  slug: string;
  declarations: ReadonlyArray<{ file: string; spec: string }>;
  previous: PackagePreviewReceipt | null;
  legacy: {
    npmVersion: string | null;
    declaredSpecs: Record<string, string> | undefined;
  };
}): { npmVersion: string | null; declaredSpecs: Record<string, string> | undefined } {
  const saved = new Map<string, string>();
  const recordSource = (source: Record<string, string> | undefined) => {
    if (source === undefined) return;
    for (const [rel, spec] of Object.entries(source)) {
      if (!saved.has(rel) && isOriginalSpec(spec, input.name, input.slug)) {
        saved.set(rel, spec);
      }
    }
  };
  recordSource(input.previous?.declaredSpecs);
  const exactCurrent = new Set<string>();
  let rootExact: string | null = null;
  for (const one of input.declarations) {
    const rel = relativePosix(input.root, one.file);
    if (isOriginalSpec(one.spec, input.name, input.slug)) {
      if (!saved.has(rel)) saved.set(rel, one.spec);
      if (SemanticVersionSchema.safeParse(one.spec).success) {
        exactCurrent.add(one.spec);
        if (rel === 'package.json') rootExact = one.spec;
      }
    }
  }
  /* Legacy backups supply pins for manifests currently pointing at a retired form, without overriding newer manual edits. */
  recordSource(input.legacy.declaredSpecs);
  const uniqueCurrent = exactCurrent.size === 1 ? ([...exactCurrent][0] ?? null) : null;
  const npmVersion =
    input.previous?.npmVersion ??
    rootExact ??
    uniqueCurrent ??
    input.legacy.npmVersion ??
    null;

  const allCovered = input.declarations.every((one) =>
    saved.has(relativePosix(input.root, one.file)),
  );
  const declaredSpecs =
    allCovered && input.declarations.length > 0
      ? Object.fromEntries(
          input.declarations.map((one) => {
            const rel = relativePosix(input.root, one.file);
            return [rel, saved.get(rel) ?? ''];
          }),
        )
      : undefined;
  return { npmVersion, declaredSpecs };
}

async function assertNotSymlink(file: string, label: string): Promise<void> {
  const stat = await lstatOrNull(file);
  if (stat?.isSymbolicLink()) {
    throw new Error(
      `package-preview-unsafe-path: ${label} must not be a symlink: ${file}`,
    );
  }
}

/**
 * Install the archive of any family package (including `stitchdevkit`) into the consumer at
 * `consumerRoot`, packed from its working tree or handed over as a `.tgz`: under `vendor/<slug>/`,
 * every manifest that declares the package pointed at it (none, when it only comes through another
 * package), `overrides.<name>` pinning every copy in each install root, and `.devkit/previews/<slug>.json` naming its bytes and source.
 */
export async function previewPackage(input: {
  consumerRoot: string;
  /** A package tree (for DevKit, `<repo>/packages/sdk`), or the path of a `.tgz` archive of one. */
  source: string;
  /** The SHA-256 the archive must have. */
  sha256?: string;
  confirm: boolean;
  /** How the archive of a tree is made; `bun pm pack` (or DevKit's `src/package-cli.ts`) by default. */
  pack?: PackPackageTree;
  /** Where the package tree stands; read from Git for directories or `{ kind: 'archive' }` for `.tgz`. */
  treeSource?: PackagePreviewReceipt['source'];
  /** Installs the consumer after the manifests change; `bun install` per boundary by default. */
  install?: (root: string, files: readonly string[]) => Promise<void>;
}): Promise<{
  status: 'dry-run' | 'previewed';
  receipt: PackagePreviewReceipt;
  warnings: string[];
  /** Manifests that declare the package and that nothing installs: left as they are. */
  skipped: string[];
  /** The linter rules of the project, written again when the package is DevKit. */
  rules: PreviewedRules | null;
}> {
  const root = path.resolve(input.consumerRoot);
  return withRunScratch({ prefix: 'devkit-package-preview' }, async (scratch) => {
    const archived = await previewArchive({
      source: path.resolve(input.source),
      scratch: scratch.root,
      ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
      ...(input.pack === undefined ? {} : { pack: input.pack }),
      ...(input.treeSource === undefined ? {} : { treeSource: input.treeSource }),
    });
    const { name } = archived;
    const declarations = await declarationsOf(root, name);
    const skipped = await skippedDeclarationsOf(root, name);
    const pinned = await rootsResolving(
      root,
      name,
      declarations.map((one) => one.file),
    );
    /* A package nobody declares still arrives through another one, and then its override is the whole preview.
     * A consumer runs DevKit by its own declaration, so DevKit needs one. */
    if (
      declarations.length === 0 &&
      (pinned.length === 0 || name === DEVKIT_PACKAGE_NAME)
    )
      throw new Error(
        `package-preview-undeclared: no manifest of ${root} declares ${name}${name === DEVKIT_PACKAGE_NAME ? '' : ' and no bun.lock of it holds a copy'}${skipped.length === 0 ? '' : ` except ${skipped.join(', ')}, which is no workspace member and has no bun.lock`}`,
      );
    /* Said before anything is installed, and by a run without `--confirm` as well. */
    const unreadable = await unreadableLocksOf(root, name);
    if (unreadable.length > 0)
      throw new Error(
        `package-preview-lock-unreadable: ${unreadable.join('; ')}; restore it, or delete it and run bun install, then preview again. Nothing was changed`,
      );
    const slug = packagePreviewSlug(name);
    const foreign = (
      await Promise.all(
        pinned.map((installRoot) =>
          foreignOverrides(root, path.join(installRoot, 'package.json'), name, slug),
        ),
      )
    ).flat();
    if (foreign.length > 0)
      throw new Error(
        `package-preview-override-foreign: ${foreign.join('; ')}; a preview pins every copy of ${name} through overrides.${name} itself and does not write over another: take that entry out and preview again`,
      );
    const previous = await readPreviousReceiptSafely(root, name);
    const legacy = await readLegacyOriginalPins(
      root,
      name,
      declarations.map((one) => one.file),
    );
    const { npmVersion, declaredSpecs } = computeOriginMetadata({
      root,
      name,
      slug,
      declarations,
      previous,
      legacy,
    });
    const warnings = await inspectPreviewNativeAssets({
      archivePath: archived.path,
      bytes: archived.bytes,
      name,
      version: archived.version,
    });
    const archive = canonicalPreviewArchiveRel(name, archived.sha256);
    const receipt = PackagePreviewReceiptSchema.parse({
      schema: PACKAGE_PREVIEW_SCHEMA,
      name,
      version: archived.version,
      archive,
      sha256: archived.sha256,
      npmVersion,
      ...(declaredSpecs === undefined ? {} : { declaredSpecs }),
      source: archived.source,
      installedAt: new Date().toISOString(),
    });
    if (!input.confirm)
      return { status: 'dry-run', receipt, warnings, skipped, rules: null };

    const directory = path.join(root, VENDOR_DIR_REL, slug);
    const previewsDir = path.join(root, PACKAGE_PREVIEW_DIR_REL);
    const archiveAbs = consumerPath(root, archive, 'preview archive');
    const receiptAbs = receiptFile(root, name);
    await assertConsumerPath(root, directory, 'preview archive directory');
    await assertConsumerPath(root, previewsDir, 'preview receipt directory');
    await assertConsumerPath(root, archiveAbs, 'preview archive');
    await assertConsumerPath(root, receiptAbs, 'preview receipt');
    await assertNotSymlink(path.join(root, '.devkit'), '.devkit');
    await assertNotSymlink(path.join(root, VENDOR_DIR_REL), VENDOR_DIR_REL);
    await assertNotSymlink(directory, `${VENDOR_DIR_REL}/${slug}`);
    await assertNotSymlink(previewsDir, PACKAGE_PREVIEW_DIR_REL);
    await assertNotSymlink(archiveAbs, archive);
    await assertNotSymlink(receiptAbs, `${PACKAGE_PREVIEW_DIR_REL}/${slug}.json`);

    /* A tree read by the gate account stays world-readable whatever the caller's umask. */
    await mkdirExactMode(directory, { mode: 0o755, recursive: true });
    await mkdirExactMode(previewsDir, { mode: 0o755, recursive: true });

    const catalogFiles: string[] = [];
    for (const file of await consumerManifests(root)) {
      await assertConsumerPath(root, file, 'consumer manifest');
      const text = await readBoundedRegularFileOrNull(file, MANIFEST_MAX_BYTES);
      if (text === null) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        // tolerates: unrelated unreadable sibling manifest does not block adding a preview to another package.
        continue;
      }
      if (
        hasLegacyTrialCatalogEntry(raw, name) ||
        hasEmptyOrInvalidLegacyTrialCatalog(raw)
      ) {
        catalogFiles.push(file);
      }
    }
    const otherPreviews = (await inspectPackagePreviews(root)).flatMap((state) =>
      state.status === 'intact' && state.receipt.name !== name ? [state.receipt] : [],
    );
    const pins = pinned.map((installRoot) => path.join(installRoot, 'package.json'));
    const catalogInstallRoots =
      catalogFiles.length > 0
        ? (await installRootsFor(root, catalogFiles)).packageRoots
        : new Map<string, string>();
    const installTargets = [
      ...new Set([
        ...pinned,
        ...catalogFiles.map((file) => catalogInstallRoots.get(file) ?? root),
      ]),
    ];
    const installTargetManifests = installTargets.map((dir) =>
      path.join(dir, 'package.json'),
    );
    const changedFiles = [
      ...new Set([...declarations.map((one) => one.file), ...pins, ...catalogFiles]),
    ];
    const rollbackTargets = [
      ...new Set([
        ...changedFiles,
        ...installTargetManifests,
        archiveAbs,
        receiptAbs,
        ...installTargets.map((dir) => path.join(dir, 'bun.lock')),
      ]),
    ];

    await restoreFilesOnFailure(rollbackTargets, async () => {
      await writeFileAtomic(archiveAbs, archived.bytes, { mode: 0o644 });
      for (const one of declarations) {
        await setDeclaredSpec(root, one.file, name, fileSpec(one.file, archiveAbs));
      }
      for (const file of catalogFiles) {
        const current = await readBoundedRegularFileOrNull(file, MANIFEST_MAX_BYTES);
        if (current === null) continue;
        const stripped = stripLegacyTrialCatalogEntry(current, name);
        if (stripped !== null) await writeProjectFile(file, stripped);
      }
      for (const file of pins) {
        await pinOverride(file, name, fileSpec(file, archiveAbs));
      }
      await writeFileAtomic(receiptAbs, `${JSON.stringify(receipt, null, 2)}\n`, {
        mode: 0o644,
      });
      if (input.install) await input.install(root, changedFiles);
      else await installPreviewedConsumer(root, changedFiles, installTargets);

      /* Installing a newly materialized boundary (e.g. scripts/release without bun.lock) may pull an
       * already-previewed transitive package from npm; pin and reinstall those roots too. */
      if (otherPreviews.length > 0 && input.install === undefined) {
        const reinstallRoots = new Set<string>();
        for (const other of otherPreviews) {
          const otherArchiveAbs = path.join(root, other.archive);
          const otherSlug = packagePreviewSlug(other.name);
          const affected = await installRootsWithStrayCopies(
            root,
            installTargets,
            other.name,
            otherArchiveAbs,
          );
          for (const installRoot of affected) {
            const manifestFile = path.join(installRoot, 'package.json');
            const conflicts = await foreignOverrides(
              root,
              manifestFile,
              other.name,
              otherSlug,
            );
            if (conflicts.length > 0) {
              throw new Error(
                `package-preview-override-foreign: ${conflicts.join('; ')}; remove that override so the active preview of ${other.name} can pin every copy`,
              );
            }
            await pinOverride(
              manifestFile,
              other.name,
              fileSpec(manifestFile, otherArchiveAbs),
            );
            reinstallRoots.add(installRoot);
          }
        }
        if (reinstallRoots.size > 0) {
          const roots = [...reinstallRoots].sort();
          await installPreviewedConsumer(
            root,
            roots.map((dir) => path.join(dir, 'package.json')),
            roots,
          );
        }
      }

      const stray = [
        ...(await strayCopiesOf(root, name, archiveAbs)),
        ...(
          await Promise.all(
            otherPreviews.map((other) =>
              strayCopiesOf(root, other.name, path.join(root, other.archive)),
            ),
          )
        ).flat(),
      ];
      if (stray.length > 0) {
        throw new Error(
          `package-preview-mixed: ${stray.join('; ')}; the install left a copy that is not the preview, so two builds would run side by side (manifest, lockfile, archive and receipt edits were rolled back; node_modules was not restored — run bun install if needed)`,
        );
      }
    });

    for (const entry of await readdirOrEmpty(directory)) {
      if (entry.startsWith(`${slug}-preview-`) && entry !== path.basename(archive)) {
        const stale = path.join(directory, entry);
        await assertConsumerPath(root, stale, 'stale preview archive');
        await rm(stale, { force: true });
      }
    }
    await cleanupLegacyFormsForPackage(root, name);
    const rules = await rebuildPreviewedRules(root, name);
    return { status: 'previewed', receipt, warnings, skipped, rules };
  });
}
