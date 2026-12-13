import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { BunPlugin } from 'bun';
import { createNativePackaging } from 'stitchkit/files/packaging';
import { z } from 'zod';
import { targetsRequireDarwinNative } from './darwin-native-targets.ts';
import { isMissing } from './fs-presence.ts';
import { resolveStitchkitFromProgram } from './program-stitchkit.ts';
import {
  describeStitchkitInstallations,
  findStitchkitInstallations,
  programStitchkitImports,
} from './stitchkit-installations.ts';

type NativePackagingFactory = typeof createNativePackaging;

const LINUX_ONLY_DARWIN_LOADER_STUB = [
  'module.exports = function loadDarwinAddon() {',
  "  const refusal = new Error('This runtime artifact was built for Linux-only targets without Darwin native addons');",
  "  refusal.code = 'STITCHKIT_NATIVE_NOT_PACKAGED';",
  '  throw refusal;',
  '};',
  '',
].join('\n');

const NativeAssetLoaderSchema = z.object({ loader: z.string().min(1) }).loose();

function realpathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (error) {
    // tolerates: missing loader path cannot be canonicalized; compare against resolved path instead.
    if (isMissing(error)) return filePath;
    throw error;
  }
}

function readStitchkitLoaderName(root: string): string {
  const manifestPath = path.join(root, 'native-assets.json');
  if (!existsSync(manifestPath)) return 'darwin-native.cjs';
  const parsed = NativeAssetLoaderSchema.safeParse(
    JSON.parse(readFileSync(manifestPath, 'utf8')),
  );
  return parsed.success ? parsed.data.loader : 'darwin-native.cjs';
}

function foreignLoaderInstallation(
  filePath: string,
  loaderName: string,
): { root: string; version: string } | undefined {
  const suffix = `/${loaderName}`;
  if (!filePath.endsWith(suffix)) return undefined;
  const root = filePath.slice(0, -suffix.length);
  const manifest = path.join(root, 'package.json');
  if (!existsSync(manifest)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    if (Reflect.get(parsed, 'name') !== 'stitchkit') return undefined;
    const version = Reflect.get(parsed, 'version');
    return { root, version: typeof version === 'string' ? version : 'unknown' };
  } catch {
    // tolerates: unreadable foreign package manifest cannot confirm a StitchKit installation.
    return undefined;
  }
}

interface LinuxOnlyProgramNativePackaging {
  readonly state: 'ready';
  readonly platform: 'linux';
  readonly architecture: readonly [];
  readonly packageVersion: string;
  readonly assets: ReadonlyArray<{
    readonly architecture: 'arm64' | 'x64';
    readonly outputPath: string;
    readonly size: number;
    readonly sha256: string;
    readonly bytes: Uint8Array;
  }>;
  readonly plugin: BunPlugin;
}

function linuxOnlyProgramNativePackaging(
  entrypoint: string,
): LinuxOnlyProgramNativePackaging {
  const provider = programStitchkitImports(entrypoint);
  const manifestPath =
    provider?.manifest ??
    createRequire(import.meta.url).resolve('stitchkit/package.json');
  const ownerRoot = path.dirname(manifestPath);
  const ownerVersion = InstalledStitchkitSchema.parse(
    JSON.parse(readFileSync(manifestPath, 'utf8')),
  ).version;
  const loaderName = readStitchkitLoaderName(ownerRoot);
  const ownerLoaderPath = path.resolve(ownerRoot, loaderName);
  const ownerLoaderReal = realpathOrSelf(ownerLoaderPath);
  const loaderFile = path.basename(loaderName);

  const plugin: BunPlugin = {
    name: 'stitchdevkit-linux-only-native-packaging',
    setup(build) {
      if (provider !== null) resolveStitchkitFromProgram(build, provider);
      build.onLoad({ filter: /\.[cm]?js$/ }, (args) => {
        if (args.path === ownerLoaderPath)
          return { contents: LINUX_ONLY_DARWIN_LOADER_STUB, loader: 'js' };
        if (path.basename(args.path) !== loaderFile) return undefined;
        if (realpathOrSelf(args.path) === ownerLoaderReal)
          return { contents: LINUX_ONLY_DARWIN_LOADER_STUB, loader: 'js' };
        const foreign = foreignLoaderInstallation(args.path, loaderName);
        if (!foreign) return undefined;
        throw new Error(
          `Native packaging of stitchkit ${ownerVersion} (${ownerRoot}) met the Darwin loader of stitchkit ${foreign.version} (${foreign.root}): the entry imports another installation, whose loader this plugin cannot package.`,
        );
      });
    },
  };

  return {
    state: 'ready',
    platform: 'linux',
    architecture: [],
    packageVersion: ownerVersion,
    assets: [],
    plugin,
  };
}

function isNativePackagingFactory(value: unknown): value is NativePackagingFactory {
  return typeof value === 'function';
}

/**
 * The Darwin kernel backend of StitchKit's file and process primitives, delivered beside a
 * bundle as one verified addon per architecture. A StitchKit bundle is a single JS file and
 * looks for these addons next to itself; without them a Darwin host reports its process-owner
 * backend `unavailable`, so a build that must run there carries them. The returned plugin and
 * assets belong to one build: the caller bundles one entry without splitting, names it
 * `entryPath`, and writes every `assets[].bytes` at its `outputPath` under the output root.
 *
 * An addon's name carries the first digits of its published SHA256 (StitchKit's `[hash]`). Two
 * programs of one output root may be packaged by different StitchKit copies, whose addons differ
 * in bytes; under one fixed name the second program could only be refused. Different bytes get
 * different names and identical bytes the same one, so the root's collision guard still refuses
 * any file whose bytes differ from what its name was written with.
 */
export function darwinNativePackaging(
  input: { entryPath: string; directory: string },
  create: NativePackagingFactory = createNativePackaging,
) {
  const native = create({
    platform: 'darwin',
    architecture: ['arm64', 'x64'],
    delivery: 'companion',
    entryPath: input.entryPath,
    assetPath: {
      arm64: `${input.directory}/darwin-arm64-[hash].node`,
      x64: `${input.directory}/darwin-x64-[hash].node`,
    },
  });
  if (native.state !== 'ready')
    throw new Error(`darwin-native-packaging-${native.state}: ${native.code}`);
  /* A StitchKit before `[hash]` (0.105.1) accepts the template as text and writes it literally. */
  for (const asset of native.assets)
    if (!digestNamed(input.directory, asset.outputPath))
      throw new Error(
        `darwin-native-packaging-unnamed: ${asset.outputPath} is not named by its digest; companion naming needs StitchKit 0.105.1 or newer`,
      );
  return native;
}

function digestNamed(directory: string, outputPath: string): boolean {
  return (
    outputPath.startsWith(`${directory}/`) &&
    /^darwin-(?:arm64|x64)-[0-9a-f]{16}\.node$/.test(
      outputPath.slice(directory.length + 1),
    )
  );
}

const InstalledStitchkitSchema = z.object({ version: z.string() }).loose();

/**
 * The Darwin backend for a program, packaged by the StitchKit the program itself imports.
 *
 * A packaging plugin intercepts the loader of the StitchKit it was created from, so a plugin
 * from another copy lets the program's own loader into the bundle unpackaged: the build
 * succeeds, writes the other copy's addon beside it, and the artifact reports its process-owner
 * backend `unavailable` on a Darwin host. DevKit's own copy is therefore not assumed when the
 * program has one: the factory and every bare StitchKit import in the emitted graph resolve
 * from the program's entrypoint, including imports inside the SDK. The installed SDK keeps
 * its own dependency for unbundled tools. A historical generation uses its own lockfile. A
 * StitchKit that has a packaging entrypoint but cannot package with these options is refused by
 * name and version, because a build that looks successful is the defect. An entrypoint that
 * resolves no StitchKit by name, or a StitchKit older than its packaging entrypoint, has nothing
 * of its own to package: DevKit's copy packages that bundle, and StitchKit refuses the build when
 * the loader it finds in the bundle belongs to another copy.
 */
export function darwinProgramNativePackaging(input: {
  entrypoint: string;
  entryPath: string;
  directory: string;
  /** Declared release targets; Darwin `.node` addons are omitted only when every target is strictly Linux. */
  targets?: readonly string[];
}) {
  if (!targetsRequireDarwinNative(input.targets))
    return linuxOnlyProgramNativePackaging(input.entrypoint);
  const provider = programStitchkitImports(input.entrypoint);
  if (!provider) return darwinNativePackaging(input);
  const { from, manifest, packaging } = provider;
  const version = InstalledStitchkitSchema.parse(
    JSON.parse(readFileSync(manifest, 'utf8')),
  ).version;
  const unavailable = (reason: string, cause?: unknown) =>
    new Error(
      `runtime-program-native-packaging-unavailable: StitchKit ${version} resolved from ${from} ${reason}`,
      { cause },
    );
  const loaded: unknown = createRequire(import.meta.url)(packaging);
  const create =
    typeof loaded === 'object' && loaded !== null
      ? Reflect.get(loaded, 'createNativePackaging')
      : undefined;
  if (!isNativePackagingFactory(create))
    throw unavailable('does not export createNativePackaging');
  try {
    const native = darwinNativePackaging(input, create);
    return {
      ...native,
      plugin: {
        name: native.plugin.name,
        setup(build: Parameters<typeof native.plugin.setup>[0]) {
          // A standalone program has one runtime provider, including its SDK's bare imports.
          resolveStitchkitFromProgram(build, provider);
          native.plugin.setup(build);
        },
      },
    };
  } catch (error) {
    /* The packer refuses a second installation without saying which import carries it. */
    const second = describeStitchkitInstallations(
      findStitchkitInstallations({ entrypoint: input.entrypoint }),
    );
    throw unavailable(
      `does not accept the companion packaging options${second ? `\n${second}` : ''}`,
      error,
    );
  }
}

/**
 * The same backend for a compiled executable: Bun embeds the addon of the one architecture
 * the executable is built for, from the bytes StitchKit verified. A compiled executable that
 * is built without it cannot read process identity on a Darwin host, and every update that
 * records an owner fails there.
 */
export function darwinEmbeddedNativePackaging(input: { architecture: 'arm64' | 'x64' }) {
  const native = createNativePackaging({
    platform: 'darwin',
    architecture: input.architecture,
    delivery: 'embedded',
  });
  if (native.state !== 'ready')
    throw new Error(`darwin-native-packaging-${native.state}: ${native.code}`);
  return native;
}
