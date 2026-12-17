import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from './canonical-json.ts';
import { fileSpec } from './consumer-update/paths.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { readdirOrEmpty } from './fs-presence.ts';
import {
  isPackageArchivePath,
  PackageIdentitySchema,
  readPackageArchive,
} from './package-archive.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  declarationsOf,
  installPreviewedConsumer,
  PACKAGE_PREVIEW_DIR_REL,
  PACKAGE_PREVIEW_SCHEMA,
  type PackagePreviewReceipt,
  PackagePreviewReceiptSchema,
  type PackPackageTree,
  packagePreviewSlug,
  packageTreeSource,
  packPackageTree,
  readPackagePreviewReceipt,
  receiptFile,
  setDeclaredSpec,
  VENDOR_DIR_REL,
} from './package-preview.ts';
import { inspectPreviewNativeAssets } from './package-preview-native-assets.ts';
import {
  foreignOverrides,
  pinOverride,
  rootsResolving,
  strayCopiesOf,
} from './package-preview-pins.ts';
import { withRunScratch } from './run-scratch.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

const DEVKIT_REFUSAL = (root: string) =>
  `package-preview-devkit-refused: DevKit is previewed from its own checkout with bun run dev:deliver --consumer ${root} --preview --confirm`;

/** The archive a preview commits, with the identity its manifest declares and where it came from. */
interface PreviewArchive {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly source: PackagePreviewReceipt['source'];
}

/**
 * The archive of a package tree packed here, or an archive its owner handed over (a `.tgz` checked
 * against `sha256` before anything reads it): a package whose tree lives on another machine, or one
 * whose published archive a script of its repository assembles, is previewed from its archive.
 */
async function previewArchive(input: {
  root: string;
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
    if (read.name === DEVKIT_PACKAGE_NAME) throw new Error(DEVKIT_REFUSAL(input.root));
    return { ...read, path: input.source, source: { kind: 'archive' } };
  }
  const identity = PackageIdentitySchema.parse(
    JSON.parse(await readFile(path.join(input.source, 'package.json'), 'utf8')),
  );
  if (identity.name === DEVKIT_PACKAGE_NAME) throw new Error(DEVKIT_REFUSAL(input.root));
  const packed = await packPackageTree(input.source, input.scratch, input.pack);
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

/**
 * Install the archive of a family package into the consumer at `consumerRoot`, packed from its
 * working tree (its own `prepack` builds it) or handed over as a `.tgz`: under `vendor/<slug>/`, every
 * manifest that declares the package pointed at it, and `.devkit/previews/<slug>.json` naming its
 * bytes and source. Nothing of the consumer is written before the archive is read and checked.
 */
export async function previewPackage(input: {
  consumerRoot: string;
  /** A package tree, or the path of a `.tgz` archive of one. */
  source: string;
  /** The SHA-256 the archive must have. */
  sha256?: string;
  confirm: boolean;
  /** How the archive of a tree is made; `bun pm pack` in the package by default. */
  pack?: PackPackageTree;
  /** Where a package tree stands; read from Git by default. */
  treeSource?: PackagePreviewReceipt['source'];
  /** Installs the consumer after the manifests change; `bun install` per boundary by default. */
  install?: (root: string, files: readonly string[]) => Promise<void>;
}): Promise<{
  status: 'dry-run' | 'previewed';
  receipt: PackagePreviewReceipt;
  warnings: string[];
}> {
  const root = path.resolve(input.consumerRoot);
  return withRunScratch({ prefix: 'devkit-package-preview' }, async (scratch) => {
    const archived = await previewArchive({
      root,
      source: path.resolve(input.source),
      scratch: scratch.root,
      ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
      ...(input.pack === undefined ? {} : { pack: input.pack }),
      ...(input.treeSource === undefined ? {} : { treeSource: input.treeSource }),
    });
    const { name } = archived;
    const declarations = await declarationsOf(root, name);
    if (declarations.length === 0)
      throw new Error(
        `package-preview-undeclared: no manifest of ${root} declares ${name}`,
      );
    const slug = packagePreviewSlug(name);
    const pinned = await rootsResolving(
      root,
      name,
      declarations.map((one) => one.file),
    );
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
    const previous = await readPackagePreviewReceipt(root, name);
    const rootSpec = declarations.find(
      (one) => one.file === path.join(root, 'package.json'),
    )?.spec;
    const npmVersion =
      previous?.npmVersion ??
      (rootSpec !== undefined && SemanticVersionSchema.safeParse(rootSpec).success
        ? rootSpec
        : null);
    const warnings = await inspectPreviewNativeAssets({
      archivePath: archived.path,
      bytes: archived.bytes,
      name,
      version: archived.version,
    });
    const archive = `${VENDOR_DIR_REL}/${slug}/${slug}-preview-${archived.sha256.slice(0, 12)}.tgz`;
    const receipt = PackagePreviewReceiptSchema.parse({
      schema: PACKAGE_PREVIEW_SCHEMA,
      name,
      version: archived.version,
      archive,
      sha256: archived.sha256,
      npmVersion,
      declaredSpecs:
        previous?.declaredSpecs ??
        Object.fromEntries(
          declarations.map((one) => [
            path.relative(root, one.file).replaceAll(path.sep, '/'),
            one.spec,
          ]),
        ),
      source: archived.source,
      installedAt: new Date().toISOString(),
    });
    if (!input.confirm) return { status: 'dry-run', receipt, warnings };
    const directory = path.join(root, VENDOR_DIR_REL, slug);
    /* A committed tree is read by the gate account too, whatever the umask of whoever ran this. */
    await mkdirExactMode(directory, { mode: 0o755, recursive: true });
    await mkdirExactMode(path.join(root, PACKAGE_PREVIEW_DIR_REL), {
      mode: 0o755,
      recursive: true,
    });
    await writeFileAtomic(path.join(root, archive), archived.bytes, { mode: 0o644 });
    for (const entry of await readdirOrEmpty(directory))
      if (entry.startsWith(`${slug}-preview-`) && entry !== path.basename(archive))
        await rm(path.join(directory, entry), { force: true });
    for (const one of declarations)
      await setDeclaredSpec(
        root,
        one.file,
        name,
        fileSpec(one.file, path.join(root, archive)),
      );
    const pins = pinned.map((installRoot) => path.join(installRoot, 'package.json'));
    for (const file of pins)
      await pinOverride(file, name, fileSpec(file, path.join(root, archive)));
    await writeFileAtomic(
      receiptFile(root, name),
      `${JSON.stringify(receipt, null, 2)}\n`,
      {
        mode: 0o644,
      },
    );
    await (input.install ?? installPreviewedConsumer)(root, [
      ...new Set([...declarations.map((one) => one.file), ...pins]),
    ]);
    const stray = await strayCopiesOf(root, name, path.join(root, archive));
    if (stray.length > 0)
      throw new Error(
        `package-preview-mixed: ${stray.join('; ')}; the install left a copy of ${name} that is not the preview, so two builds would run side by side: pin that install root with overrides.${name} and preview again`,
      );
    return { status: 'previewed', receipt, warnings };
  });
}
