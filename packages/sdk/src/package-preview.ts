import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularBytes, readBoundedRegularFileOrNull } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from './command.ts';
import type { PreviewPin } from './consumer-dependency-overrides.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import { relativePosix } from './consumer-manifest-discovery.ts';
import { orderInstallRootsDeepestFirst } from './consumer-update/install-order.ts';
import { updateManifestDependencySpec } from './consumer-update/manifest-edit.ts';
import {
  archiveFromSpec,
  assertConsumerPath,
  consumerPath,
  fileSpec,
} from './consumer-update/paths.ts';
import {
  type DependencySection,
  INSTALL_DEPENDENCY_SECTIONS,
} from './consumer-update/schemas.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { packPackageTreeWithBuildGuard } from './package-preview-build.ts';
import {
  canonicalPreviewArchiveRel,
  PACKAGE_PREVIEW_DIR_REL,
  PACKAGE_PREVIEW_SCHEMA,
  type PackagePreviewReceipt,
  PackagePreviewReceiptSchema,
  packagePreviewSlug,
  receiptFile,
} from './package-preview-contract.ts';
import {
  consumerManifests,
  previewManifests,
  strayCopiesOf,
} from './package-preview-pins.ts';

/**
 * A preview of any family package (including `stitchdevkit` itself): the archive of its working
 * tree under `vendor/<slug>/`, every declaring manifest pointed at it, `overrides.<name>` pinning
 * every copy in each install root, and a single receipt under `.devkit/previews/<slug>.json`.
 * Leave it uncommitted for a local trial, commit it only when releasing on an unpublished version,
 * and retire it back to npm with `devkit preview retire`.
 */
const COMMAND_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const RECEIPT_MAX_BYTES = 64 * 1024;
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;
const JsonObjectSchema = z.record(z.string(), z.unknown());

/** One preview as the consumer holds it: intact, or the reason it is not. */
type PackagePreviewState =
  | { readonly status: 'intact'; readonly receipt: PackagePreviewReceipt }
  | { readonly status: 'invalid'; readonly name: string; readonly reason: string };

async function readManifest(root: string, file: string) {
  await assertConsumerPath(root, file, 'package manifest');
  const text = await readFile(file, 'utf8');
  return { text, parsed: JsonObjectSchema.parse(JSON.parse(text)) };
}

function allDeclaredSpecs(
  parsed: Record<string, unknown>,
  name: string,
): { section: DependencySection; spec: string }[] {
  const found: { section: DependencySection; spec: string }[] = [];
  for (const section of INSTALL_DEPENDENCY_SECTIONS) {
    const group = JsonObjectSchema.safeParse(parsed[section]);
    const spec = group.success ? group.data[name] : undefined;
    if (typeof spec === 'string') found.push({ section, spec });
  }
  return found;
}

/** The manifests that declare `name` and that nothing installs, relative to the root. */
export async function skippedDeclarationsOf(
  root: string,
  name: string,
): Promise<string[]> {
  const { skipped } = await previewManifests(root);
  const found: string[] = [];
  for (const file of skipped)
    if (allDeclaredSpecs((await readManifest(root, file)).parsed, name).length > 0)
      found.push(relativePosix(root, file));
  return found;
}

/** Every manifest something installs that declares `name`, with the section and the spec it declares. */
export async function declarationsOf(root: string, name: string) {
  const found: { file: string; section: DependencySection; spec: string }[] = [];
  for (const file of await consumerManifests(root)) {
    const { parsed } = await readManifest(root, file);
    const specs = allDeclaredSpecs(parsed, name);
    if (specs.length > 1) {
      throw new Error(
        `package-preview-manifest-invalid: ${relativePosix(root, file)} declares ${name} in multiple sections (${specs.map((item) => item.section).join(', ')})`,
      );
    }
    const first = specs[0];
    if (first) found.push({ file, ...first });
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
  const specs = allDeclaredSpecs(parsed, name);
  if (specs.length > 1) {
    throw new Error(
      `package-preview-manifest-invalid: ${relativePosix(root, file)} declares ${name} in multiple sections (${specs.map((item) => item.section).join(', ')})`,
    );
  }
  const declared = specs[0];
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

/** Run a bounded preview helper command with the ambient environment minus inspector flags. */
export async function runPreviewCommand(
  argv: readonly [executable: string, ...args: string[]],
  cwd: string,
  label: string,
  environmentAdditions: Readonly<Record<string, string | undefined>> = {},
): Promise<string> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: ambientEnvironmentWithoutInspector(environmentAdditions),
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
  explicitRoots?: readonly string[],
): Promise<void> {
  let targetRoots: readonly string[];
  if (explicitRoots !== undefined) {
    targetRoots = explicitRoots;
  } else {
    const manifestFiles: string[] = [];
    for (const file of files) {
      if (path.basename(file) === 'package.json' && (await lstatOrNull(file)) !== null)
        manifestFiles.push(file);
    }
    targetRoots =
      manifestFiles.length > 0
        ? (await resolveConsumerInstallRoots(root, manifestFiles)).roots
        : [];
  }
  const ordered = orderInstallRootsDeepestFirst(targetRoots);
  for (let index = 0; index < ordered.length; index += 1) {
    const cwd = ordered[index];
    if (cwd === undefined) continue;
    try {
      await runPreviewCommand(['bun', 'install'], cwd, `bun install (${cwd})`);
    } catch (error) {
      if (index === 0) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message}; manifest and lockfile edits were rolled back, but node_modules in earlier install roots was not restored`,
        { cause: error },
      );
    }
  }
}

/** How a package tree becomes one archive in `destination`. */
export type PackPackageTree = (packageRoot: string, destination: string) => Promise<void>;

/** The commit a package tree stands on, and whether it carries changes beyond it. */
export async function packageTreeSource(
  packageRoot: string,
): Promise<{ commit: string; dirty: boolean }> {
  return {
    commit: await runPreviewCommand(
      ['git', 'rev-parse', 'HEAD'],
      packageRoot,
      'git rev-parse HEAD',
    ),
    dirty:
      (
        await runPreviewCommand(
          ['git', 'status', '--porcelain'],
          packageRoot,
          'git status',
        )
      ).length > 0,
  };
}

/**
 * Pack the tree at `packageRoot` into the empty `scratch` (`bun pm pack` by default, preceded by
 * `bun run build` when the package declares `scripts.build` without `prepack`, and guarded against
 * stale/missing built outputs) and name the one archive.
 */
export async function packPackageTree(
  packageRoot: string,
  scratch: string,
  pack?: PackPackageTree,
): Promise<string> {
  await (
    pack ??
    ((cwd, destination) =>
      packPackageTreeWithBuildGuard({
        packageRoot: cwd,
        runBuild: (dir) =>
          runPreviewCommand(['bun', 'run', 'build'], dir, 'bun run build').then(
            () => undefined,
          ),
        runPack: (dir) =>
          runPreviewCommand(
            ['bun', 'pm', 'pack', '--destination', destination, '--quiet'],
            dir,
            'bun pm pack',
          ).then(() => undefined),
      }))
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

/** The receipt of the consumer's preview of `name`, or `null` when it holds none. */
export async function readPackagePreviewReceipt(
  root: string,
  name: string,
): Promise<PackagePreviewReceipt | null> {
  const file = receiptFile(root, name);
  await assertConsumerPath(root, file, 'preview receipt');
  const text = await readBoundedRegularFileOrNull(file, RECEIPT_MAX_BYTES);
  return text === null ? null : PackagePreviewReceiptSchema.parse(JSON.parse(text));
}

async function inspectOneReceipt(
  root: string,
  entry: string,
): Promise<PackagePreviewState | null> {
  const slugName = entry.slice(0, -'.json'.length);
  const entryPath = path.join(root, PACKAGE_PREVIEW_DIR_REL, entry);
  let rawJson: unknown;
  try {
    await assertConsumerPath(root, entryPath, 'preview receipt');
    const text = await readBoundedRegularFileOrNull(entryPath, RECEIPT_MAX_BYTES);
    if (text === null) return null;
    rawJson = JSON.parse(text);
  } catch (error) {
    // tolerates: unreadable, empty, oversized, symlinked or malformed receipt is reported as invalid.
    return {
      status: 'invalid',
      name: slugName,
      reason: `${PACKAGE_PREVIEW_DIR_REL}/${entry} cannot be read (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const parsed = PackagePreviewReceiptSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      status: 'invalid',
      name: slugName,
      reason: `${PACKAGE_PREVIEW_DIR_REL}/${entry} is not a ${PACKAGE_PREVIEW_SCHEMA} receipt`,
    };
  }
  const receipt = parsed.data;
  const expectedEntry = `${packagePreviewSlug(receipt.name)}.json`;
  if (entry !== expectedEntry) {
    return {
      status: 'invalid',
      name: slugName,
      reason: `${PACKAGE_PREVIEW_DIR_REL}/${entry} names ${receipt.name}, expected filename ${expectedEntry}`,
    };
  }
  const expectedArchive = canonicalPreviewArchiveRel(receipt.name, receipt.sha256);
  if (receipt.archive !== expectedArchive) {
    return {
      status: 'invalid',
      name: receipt.name,
      reason: `archive "${receipt.archive}" does not match canonical path "${expectedArchive}"`,
    };
  }
  let archiveAbs: string;
  let bytes: Buffer;
  try {
    archiveAbs = consumerPath(root, receipt.archive, 'preview archive');
    await assertConsumerPath(root, archiveAbs, 'preview archive');
    bytes = await readBoundedRegularBytes(archiveAbs, TARBALL_MAX_BYTES);
  } catch (error) {
    if (isMissing(error)) {
      return {
        status: 'invalid',
        name: receipt.name,
        reason: `${receipt.archive} is missing`,
      };
    }
    return {
      status: 'invalid',
      name: receipt.name,
      reason: `${receipt.archive} cannot be read (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (sha256Hex(bytes) !== receipt.sha256) {
    return {
      status: 'invalid',
      name: receipt.name,
      reason: `${receipt.archive} is not the archive the receipt names (${receipt.sha256.slice(0, 12)})`,
    };
  }
  let declarations: Awaited<ReturnType<typeof declarationsOf>>;
  try {
    declarations = await declarationsOf(root, receipt.name);
  } catch (error) {
    // tolerates: unreadable or conflicting manifest marks this preview invalid instead of crashing doctor.
    return {
      status: 'invalid',
      name: receipt.name,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (receipt.name === DEVKIT_PACKAGE_NAME && declarations.length === 0) {
    return {
      status: 'invalid',
      name: receipt.name,
      reason: `no manifest declares ${receipt.name} while ${PACKAGE_PREVIEW_DIR_REL}/${entry} is present`,
    };
  }
  for (const declared of declarations) {
    const mismatch =
      receipt.name === DEVKIT_PACKAGE_NAME
        ? declared.spec !== fileSpec(declared.file, archiveAbs)
        : archiveFromSpec(declared.file, declared.spec) !== archiveAbs;
    if (mismatch) {
      return {
        status: 'invalid',
        name: receipt.name,
        reason: `${relativePosix(root, declared.file)} pins ${receipt.name} to ${declared.spec}, not to ${receipt.name === DEVKIT_PACKAGE_NAME ? fileSpec(declared.file, archiveAbs) : receipt.archive}`,
      };
    }
  }
  const stray = await strayCopiesOf(root, receipt.name, archiveAbs);
  if (stray.length > 0) {
    return {
      status: 'invalid',
      name: receipt.name,
      reason: `${stray.join('; ')}: two builds of ${receipt.name} would run side by side; preview it again to pin every copy`,
    };
  }
  return { status: 'intact', receipt };
}

/**
 * Every package preview the consumer holds, each intact or with the reason it is not: the receipt
 * parses under its own slug, its canonical archive matches SHA-256, every declaring manifest points
 * at it, and no lockfile resolves a stray copy.
 */
export async function inspectPackagePreviews(
  consumerRoot: string,
): Promise<PackagePreviewState[]> {
  const root = path.resolve(consumerRoot);
  const previewsDir = path.join(root, PACKAGE_PREVIEW_DIR_REL);
  const dirStat = await lstatOrNull(previewsDir);
  if (dirStat === null) return [];
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [
      {
        status: 'invalid',
        name: PACKAGE_PREVIEW_DIR_REL,
        reason: `${PACKAGE_PREVIEW_DIR_REL} is not a regular directory`,
      },
    ];
  }
  let entries: string[];
  try {
    entries = (await readdirOrEmpty(previewsDir)).sort();
  } catch (error) {
    // tolerates: unreadable previews directory marks the preview state invalid instead of crashing doctor.
    return [
      {
        status: 'invalid',
        name: PACKAGE_PREVIEW_DIR_REL,
        reason: `${PACKAGE_PREVIEW_DIR_REL} cannot be read (${error instanceof Error ? error.message : String(error)})`,
      },
    ];
  }
  const states: PackagePreviewState[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const state = await inspectOneReceipt(root, entry);
    if (state !== null) states.push(state);
  }
  return states;
}

/** Refuse a release of a consumer holding a preview that is not intact; an intact one is released. */
export async function assertPackagePreviewsIntact(
  consumerRoot: string,
  options: { readonly skipNames?: ReadonlySet<string> } = {},
): Promise<void> {
  const invalid = (await inspectPackagePreviews(consumerRoot)).flatMap((state) =>
    state.status === 'invalid' && !options.skipNames?.has(state.name)
      ? [`${state.name}: ${state.reason}`]
      : [],
  );
  if (invalid.length > 0)
    throw new Error(
      `release-package-preview-invalid: ${invalid.join('; ')}; preview it again with devkit preview add <package-dir | archive.tgz> --confirm, or retire it with devkit preview retire <name> --version <version> --confirm`,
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
