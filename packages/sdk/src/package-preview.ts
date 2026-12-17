import { readFile, rm } from 'node:fs/promises';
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
import { archiveFromSpec, assertConsumerPath } from './consumer-update/paths.ts';
import type { DependencySection } from './consumer-update/schemas.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import {
  consumerManifests,
  installRoots,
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
export const PACKAGE_PREVIEW_SCHEMA = 'package-preview/v1';
export const PACKAGE_PREVIEW_DIR_REL = '.devkit/previews';
export const VENDOR_DIR_REL = 'vendor';
const COMMAND_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const JsonObjectSchema = z.record(z.string(), z.unknown());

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
  /**
   * Where the archive came from: the commit the package tree it was packed from stood on and whether
   * it carried changes beyond it, or `{ kind: 'archive' }` for an archive its owner handed over.
   */
  source: z.union([
    z.strictObject({ commit: GitShaSchema, dirty: z.boolean() }),
    z.strictObject({ kind: z.literal('archive') }),
  ]),
  installedAt: z.string().min(1),
});
export type PackagePreviewReceipt = z.infer<typeof PackagePreviewReceiptSchema>;

/** One preview as the consumer holds it: intact, or the reason it is not. */
type PackagePreviewState =
  | { readonly status: 'intact'; readonly receipt: PackagePreviewReceipt }
  | { readonly status: 'invalid'; readonly name: string; readonly reason: string };

/** The file name a package's archive and receipt carry: `@scope/name` becomes `scope-name`. */
export function packagePreviewSlug(name: string): string {
  return name.replace(/^@/u, '').replace('/', '-');
}

export function receiptFile(root: string, name: string): string {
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

/** Point the declaration of `name` in `file` at `spec`, in the section that declares it. */
export async function setDeclaredSpec(
  root: string,
  file: string,
  name: string,
  spec: string,
) {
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

/** Install a consumer whose manifests a preview changed: `bun install` per install root, deepest first. */
export async function installPreviewedConsumer(
  root: string,
  files: readonly string[],
): Promise<void> {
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
  const receipt = await readPackagePreviewReceipt(root, input.name);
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
  for (const one of pointing)
    await setDeclaredSpec(root, one.file, input.name, specOf(one.file));
  for (const file of pins) await unpinOverride(file, input.name, archive, true);
  await rm(archive, { force: true });
  await rm(receiptFile(root, input.name), { force: true });
  await (input.install ?? installPreviewedConsumer)(root, files);
  return { status: 'retired', manifests, pinned };
}

/** The receipt of the consumer's preview of `name`, or `null` when it holds none. */
export async function readPackagePreviewReceipt(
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
