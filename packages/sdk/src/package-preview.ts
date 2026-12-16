import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from './command.ts';
import type { PreviewPin } from './consumer-dependency-overrides.ts';
import { orderInstallRootsDeepestFirst } from './consumer-update/install-order.ts';
import { updateManifestDependencySpec } from './consumer-update/manifest-edit.ts';
import {
  archiveFromSpec,
  assertConsumerPath,
  fileSpec,
} from './consumer-update/paths.ts';
import type { DependencySection } from './consumer-update/schemas.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { inspectPreviewNativeAssets } from './package-preview-native-assets.ts';
import {
  consumerManifests,
  foreignOverrides,
  installRoots,
  pinOverride,
  rootsResolving,
  strayCopiesOf,
  unpinOverride,
} from './package-preview-pins.ts';
import { SemanticVersionSchema } from './semantic-version.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

/**
 * A preview of a family package: the archive of its working tree, committed with a private consumer
 * so the consumer releases with a version the package has not published yet, and taken back to npm
 * once it has. DevKit's own preview has its own receipt (`dev:deliver --preview`), because the
 * verifiers of the installed DevKit read it; every other package is previewed here.
 */
const PACKAGE_PREVIEW_SCHEMA = 'package-preview/v1';
const PACKAGE_PREVIEW_DIR_REL = '.devkit/previews';
const VENDOR_DIR_REL = 'vendor';
const COMMAND_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const JsonObjectSchema = z.record(z.string(), z.unknown());
export const PackageIdentitySchema = z.object({
  name: z.string().regex(/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u),
  version: SemanticVersionSchema,
});

export const PackagePreviewReceiptSchema = z.strictObject({
  schema: z.literal(PACKAGE_PREVIEW_SCHEMA),
  /** The npm name of the previewed package. */
  name: z.string().min(1),
  /** The version its tree declared when it was packed. */
  version: SemanticVersionSchema,
  /** The archive, relative to the consumer root. */
  archive: z.string().min(1),
  /** SHA-256 of the archive bytes, the identity of the preview. */
  sha256: Sha256HexSchema,
  /** The npm version the consumer pinned before the first preview, or null when it pinned none. */
  npmVersion: SemanticVersionSchema.nullable(),
  /**
   * The spec each declaring manifest held before the first preview, by path relative to the
   * consumer, which `retire` gives back without a version. Absent from a receipt written before it.
   */
  declaredSpecs: z.record(z.string().min(1), z.string().min(1)).optional(),
  /** The commit the package tree stood on, and whether it carried changes beyond it. */
  source: z.strictObject({ commit: GitShaSchema, dirty: z.boolean() }),
  installedAt: z.string().min(1),
});
type PackagePreviewReceipt = z.infer<typeof PackagePreviewReceiptSchema>;

/** One preview as the consumer holds it: intact, or the reason it is not. */
type PackagePreviewState =
  | { readonly status: 'intact'; readonly receipt: PackagePreviewReceipt }
  | { readonly status: 'invalid'; readonly name: string; readonly reason: string };

/** The file name a package's archive and receipt carry: `@scope/name` becomes `scope-name`. */
export function packagePreviewSlug(name: string): string {
  return name.replace(/^@/u, '').replace('/', '-');
}

function receiptFile(root: string, name: string): string {
  return path.join(root, PACKAGE_PREVIEW_DIR_REL, `${packagePreviewSlug(name)}.json`);
}

async function readManifest(root: string, file: string) {
  await assertConsumerPath(root, file, 'package manifest');
  const text = await readFile(file, 'utf8');
  return { text, parsed: JsonObjectSchema.parse(JSON.parse(text)) };
}

function declaredSpec(
  parsed: Record<string, unknown>,
  name: string,
): { section: DependencySection; spec: string } | null {
  for (const section of SECTIONS) {
    const group = JsonObjectSchema.safeParse(parsed[section]);
    const spec = group.success ? group.data[name] : undefined;
    if (typeof spec === 'string') return { section, spec };
  }
  return null;
}

/** Every manifest that declares `name`, with the section and the spec it declares. */
export async function declarationsOf(root: string, name: string) {
  const found: { file: string; section: DependencySection; spec: string }[] = [];
  for (const file of await consumerManifests(root)) {
    const { parsed } = await readManifest(root, file);
    const declared = declaredSpec(parsed, name);
    if (declared) found.push({ file, ...declared });
  }
  return found;
}

async function setSpec(root: string, file: string, name: string, spec: string) {
  const { text, parsed } = await readManifest(root, file);
  const declared = declaredSpec(parsed, name);
  if (!declared)
    throw new Error(`package-preview-manifest-invalid: ${file} does not declare ${name}`);
  const group = { ...JsonObjectSchema.parse(parsed[declared.section]), [name]: spec };
  await writeFileAtomic(
    file,
    updateManifestDependencySpec({
      text,
      section: declared.section,
      name,
      spec,
      expected: { ...parsed, [declared.section]: group },
    }),
  );
}

async function run(
  argv: readonly [executable: string, ...args: string[]],
  cwd: string,
  label: string,
): Promise<string> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  requireExitZero(outcome, label);
  return commandText(outcome, 'stdout', { trim: true });
}

async function install(root: string, files: readonly string[]): Promise<void> {
  const roots = new Set([root]);
  for (const file of files) {
    const directory = path.dirname(file);
    if ((await lstatOrNull(path.join(directory, 'bun.lock'))) !== null)
      roots.add(directory);
  }
  for (const cwd of orderInstallRootsDeepestFirst(roots))
    await run(['bun', 'install'], cwd, `bun install (${cwd})`);
}

/** How a package tree becomes one archive in `destination`. */
export type PackPackageTree = (packageRoot: string, destination: string) => Promise<void>;

/** The commit a package tree stands on, and whether it carries changes beyond it. */
export async function packageTreeSource(
  packageRoot: string,
): Promise<{ commit: string; dirty: boolean }> {
  return {
    commit: await run(['git', 'rev-parse', 'HEAD'], packageRoot, 'git rev-parse HEAD'),
    dirty:
      (await run(['git', 'status', '--porcelain'], packageRoot, 'git status')).length > 0,
  };
}

/** Pack the tree at `packageRoot` into the empty `scratch` (`bun pm pack` by default) and name the one archive. */
export async function packPackageTree(
  packageRoot: string,
  scratch: string,
  pack?: PackPackageTree,
): Promise<string> {
  await (
    pack ??
    ((cwd, destination) =>
      run(
        ['bun', 'pm', 'pack', '--destination', destination, '--quiet'],
        cwd,
        'bun pm pack',
      ).then(() => undefined))
  )(packageRoot, scratch);
  const packed = (await readdirOrEmpty(scratch)).filter((entry) =>
    entry.endsWith('.tgz'),
  );
  if (packed.length !== 1)
    throw new Error(
      `package-preview-pack-ambiguous: ${packageRoot} packed ${packed.length} archives`,
    );
  return path.join(scratch, packed[0] ?? '');
}

/**
 * Pack the working tree of the package at `packageRoot` (its own `prepack` builds it) and install the
 * archive into the consumer at `consumerRoot`: under `vendor/<slug>/`, every manifest that declares the
 * package pointed at it, and `.devkit/previews/<slug>.json` naming its bytes and source.
 */
export async function previewPackage(input: {
  consumerRoot: string;
  packageRoot: string;
  confirm: boolean;
  /** How the archive is made; `bun pm pack` in the package by default. */
  pack?: PackPackageTree;
  /** Where the package tree stands; read from Git by default. */
  source?: PackagePreviewReceipt['source'];
  /** Installs the consumer after the manifests change; `bun install` per boundary by default. */
  install?: (root: string, files: readonly string[]) => Promise<void>;
}): Promise<{
  status: 'dry-run' | 'previewed';
  receipt: PackagePreviewReceipt;
  warnings: string[];
}> {
  const root = path.resolve(input.consumerRoot);
  const packageRoot = path.resolve(input.packageRoot);
  const identity = PackageIdentitySchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );
  if (identity.name === DEVKIT_PACKAGE_NAME)
    throw new Error(
      `package-preview-devkit-refused: DevKit is previewed from its own checkout with bun run dev:deliver --consumer ${root} --preview --confirm`,
    );
  const declarations = await declarationsOf(root, identity.name);
  if (declarations.length === 0)
    throw new Error(
      `package-preview-undeclared: no manifest of ${root} declares ${identity.name}`,
    );
  const slug = packagePreviewSlug(identity.name);
  const pinned = await rootsResolving(
    root,
    identity.name,
    declarations.map((one) => one.file),
  );
  const foreign = (
    await Promise.all(
      pinned.map((installRoot) =>
        foreignOverrides(
          root,
          path.join(installRoot, 'package.json'),
          identity.name,
          slug,
        ),
      ),
    )
  ).flat();
  if (foreign.length > 0)
    throw new Error(
      `package-preview-override-foreign: ${foreign.join('; ')}; a preview pins every copy of ${identity.name} through overrides.${identity.name} itself and does not write over another: take that entry out and preview again`,
    );
  const previous = await readReceipt(root, identity.name);
  const rootSpec = declarations.find(
    (one) => one.file === path.join(root, 'package.json'),
  )?.spec;
  const npmVersion =
    previous?.npmVersion ??
    (rootSpec !== undefined && SemanticVersionSchema.safeParse(rootSpec).success
      ? rootSpec
      : null);
  const source = input.source ?? (await packageTreeSource(packageRoot));
  const scratch = path.join(root, PACKAGE_PREVIEW_DIR_REL, `.pack-${process.pid}`);
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  try {
    const packedPath = await packPackageTree(packageRoot, scratch, input.pack);
    const bytes = new Uint8Array(await readFile(packedPath));
    const warnings = await inspectPreviewNativeAssets({
      archivePath: packedPath,
      bytes,
      name: identity.name,
      version: identity.version,
    });
    const sha256 = sha256Hex(bytes);
    const archive = `${VENDOR_DIR_REL}/${slug}/${slug}-preview-${sha256.slice(0, 12)}.tgz`;
    const receipt = PackagePreviewReceiptSchema.parse({
      schema: PACKAGE_PREVIEW_SCHEMA,
      name: identity.name,
      version: identity.version,
      archive,
      sha256,
      npmVersion,
      declaredSpecs:
        previous?.declaredSpecs ??
        Object.fromEntries(
          declarations.map((one) => [
            path.relative(root, one.file).replaceAll(path.sep, '/'),
            one.spec,
          ]),
        ),
      source,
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
    await writeFileAtomic(path.join(root, archive), bytes, { mode: 0o644 });
    for (const entry of await readdirOrEmpty(directory))
      if (entry.startsWith(`${slug}-preview-`) && entry !== path.basename(archive))
        await rm(path.join(directory, entry), { force: true });
    for (const one of declarations)
      await setSpec(
        root,
        one.file,
        identity.name,
        fileSpec(one.file, path.join(root, archive)),
      );
    const pins = pinned.map((installRoot) => path.join(installRoot, 'package.json'));
    for (const file of pins)
      await pinOverride(file, identity.name, fileSpec(file, path.join(root, archive)));
    await writeFileAtomic(
      receiptFile(root, identity.name),
      `${JSON.stringify(receipt, null, 2)}\n`,
      {
        mode: 0o644,
      },
    );
    await (input.install ?? install)(root, [
      ...new Set([...declarations.map((one) => one.file), ...pins]),
    ]);
    const stray = await strayCopiesOf(root, identity.name, path.join(root, archive));
    if (stray.length > 0)
      throw new Error(
        `package-preview-mixed: ${stray.join('; ')}; the install left a copy of ${identity.name} that is not the preview, so two builds would run side by side: pin that install root with overrides.${identity.name} and preview again`,
      );
    return { status: 'previewed', receipt, warnings };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Take a previewed package back to npm: every manifest that points at the archive pins `version`,
 * or without one the spec it held before the preview, and the archive and its receipt go.
 * `version` is never below the npm version the consumer had before the preview.
 */
export async function retirePackagePreview(input: {
  consumerRoot: string;
  name: string;
  version?: string;
  confirm: boolean;
  /** Installs the consumer after the manifests change; `bun install` per boundary by default. */
  install?: (root: string, files: readonly string[]) => Promise<void>;
}): Promise<{ status: 'dry-run' | 'retired'; manifests: string[]; pinned: string }> {
  const root = path.resolve(input.consumerRoot);
  const receipt = await readReceipt(root, input.name);
  if (receipt === null)
    throw new Error(`package-preview-absent: ${root} holds no preview of ${input.name}`);
  const before = receipt.declaredSpecs;
  if (input.version === undefined && before === undefined)
    throw new Error(
      `package-preview-retire-version-required: the preview of ${input.name} was taken before its receipt kept the specs it replaced; name the npm version with --version`,
    );
  const version =
    input.version === undefined ? null : SemanticVersionSchema.parse(input.version);
  const specOf = (file: string): string =>
    version ??
    before?.[path.relative(root, file).replaceAll(path.sep, '/')] ??
    receipt.npmVersion ??
    receipt.version;
  if (
    version !== null &&
    receipt.npmVersion !== null &&
    Bun.semver.order(version, receipt.npmVersion) < 0
  )
    throw new Error(
      `package-preview-retire-downgrade: ${input.name} ${version} is below ${receipt.npmVersion}, the npm version before the preview`,
    );
  const pointing = (await declarationsOf(root, input.name)).filter(
    (one) => archiveFromSpec(one.file, one.spec) === path.join(root, receipt.archive),
  );
  const archive = path.join(root, receipt.archive);
  const pins: string[] = [];
  for (const installRoot of await installRoots(root)) {
    const file = path.join(installRoot, 'package.json');
    if (await unpinOverride(file, input.name, archive, false)) pins.push(file);
  }
  const files = [...new Set([...pointing.map((one) => one.file), ...pins])];
  const manifests = files.map((file) => path.relative(root, file)).sort();
  const pinned = version ?? 'the specs it replaced';
  if (!input.confirm) return { status: 'dry-run', manifests, pinned };
  for (const one of pointing) await setSpec(root, one.file, input.name, specOf(one.file));
  for (const file of pins) await unpinOverride(file, input.name, archive, true);
  await rm(archive, { force: true });
  await rm(receiptFile(root, input.name), { force: true });
  await (input.install ?? install)(root, files);
  return { status: 'retired', manifests, pinned };
}

async function readReceipt(
  root: string,
  name: string,
): Promise<PackagePreviewReceipt | null> {
  const text = await readBoundedRegularFileOrNull(receiptFile(root, name));
  return text === null ? null : PackagePreviewReceiptSchema.parse(JSON.parse(text));
}

/**
 * Every package preview the consumer holds, each intact or with the reason it is not: the receipt
 * parses, its archive is a file whose SHA-256 is the receipt's, and the root manifest points at it.
 */
export async function inspectPackagePreviews(
  consumerRoot: string,
): Promise<PackagePreviewState[]> {
  const root = path.resolve(consumerRoot);
  const states: PackagePreviewState[] = [];
  for (const entry of (
    await readdirOrEmpty(path.join(root, PACKAGE_PREVIEW_DIR_REL))
  ).sort()) {
    if (!entry.endsWith('.json')) continue;
    const name = entry.slice(0, -'.json'.length);
    const text = await readBoundedRegularFileOrNull(
      path.join(root, PACKAGE_PREVIEW_DIR_REL, entry),
    );
    const parsed = PackagePreviewReceiptSchema.safeParse(
      text === null ? null : JSON.parse(text),
    );
    if (!parsed.success) {
      states.push({
        status: 'invalid',
        name,
        reason: `${PACKAGE_PREVIEW_DIR_REL}/${entry} is not a ${PACKAGE_PREVIEW_SCHEMA} receipt`,
      });
      continue;
    }
    const receipt = parsed.data;
    const invalid = (reason: string) =>
      states.push({ status: 'invalid', name: receipt.name, reason });
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path.join(root, receipt.archive)));
    } catch (error) {
      if (!isMissing(error)) throw error;
      invalid(`${receipt.archive} is missing`);
      continue;
    }
    if (sha256Hex(bytes) !== receipt.sha256) {
      invalid(
        `${receipt.archive} is not the archive the receipt names (${receipt.sha256.slice(0, 12)})`,
      );
      continue;
    }
    const rootManifest = path.join(root, 'package.json');
    const declared = declaredSpec(
      (await readManifest(root, rootManifest)).parsed,
      receipt.name,
    );
    if (
      declared !== null &&
      archiveFromSpec(rootManifest, declared.spec) !== path.join(root, receipt.archive)
    ) {
      invalid(
        `package.json pins ${receipt.name} to ${declared.spec}, not to ${receipt.archive}`,
      );
      continue;
    }
    const stray = await strayCopiesOf(
      root,
      receipt.name,
      path.join(root, receipt.archive),
    );
    if (stray.length > 0) {
      invalid(
        `${stray.join('; ')}: two builds of ${receipt.name} would run side by side; preview it again to pin every copy`,
      );
      continue;
    }
    states.push({ status: 'intact', receipt });
  }
  return states;
}

/** Refuse a release of a consumer holding a preview that is not intact; an intact one is released. */
export async function assertPackagePreviewsIntact(consumerRoot: string): Promise<void> {
  const invalid = (await inspectPackagePreviews(consumerRoot)).filter(
    (state) => state.status === 'invalid',
  );
  if (invalid.length > 0)
    throw new Error(
      `release-package-preview-invalid: ${invalid.map((state) => `${state.name}: ${state.reason}`).join('; ')}; preview it again with devkit preview <package-dir>, or retire it with devkit preview retire <name> --version <version>`,
    );
}

/** The consumer's package previews by name, as the SDK checks read them: intact with their archive, or why not. */
export async function packagePreviewPins(
  consumerRoot: string,
): Promise<Map<string, PreviewPin>> {
  const root = path.resolve(consumerRoot);
  return new Map(
    (await inspectPackagePreviews(root)).map((state): [string, PreviewPin] =>
      state.status === 'intact'
        ? [
            state.receipt.name,
            {
              status: 'intact',
              archive: path.join(root, state.receipt.archive),
              version: state.receipt.version,
            },
          ]
        : [state.name, { status: 'invalid', reason: state.reason }],
    ),
  );
}
