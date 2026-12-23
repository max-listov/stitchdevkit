import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import type { darwinProgramNativePackaging } from '../../../src/darwin-native-packaging.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/index.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import {
  classifyCacheInputPath,
  isPortableBundleSafe,
  type PortableScopeBase,
  resolvePortableInput,
} from './artifact-bundle-cache-scope.ts';

const RUNTIME_BUNDLE_CACHE_BATCH_SIZE = 32;
const RUNTIME_BUNDLE_CACHE_MAX_ENTRIES = 256;

const BundleOutputKindSchema = z.enum([
  'entry-point',
  'chunk',
  'asset',
  'sourcemap',
  'bytecode',
]);

const BundleCacheInputSchema = z.strictObject({
  scope: z.enum(['relative', 'absolute']),
  path: z.string().min(1),
  sha256: Sha256HexSchema,
});
type BundleCacheInput = z.infer<typeof BundleCacheInputSchema>;

const BundleCacheMetadataSchema = z.strictObject({
  schema: z.literal('devkit-runtime-bundle-cache/v2'),
  buildCwd: z.string().min(1),
  resolutionFingerprint: Sha256HexSchema.nullable(),
  inputs: z.array(BundleCacheInputSchema),
  outputs: z.array(
    z.strictObject({
      file: z.string().min(1),
      path: z.string().min(1),
      kind: BundleOutputKindSchema,
      digest: Sha256HexSchema,
      size: z.number().int().nonnegative(),
    }),
  ),
  metafile: z.object({
    inputs: z.record(z.string(), z.unknown()),
    outputs: z.record(z.string(), z.unknown()),
  }),
});

interface RuntimeProgramCacheProgramInput {
  entrypoint: string;
  files?: Readonly<Record<string, string>>;
  minify?: boolean;
}

export interface RuntimeProgramOutput {
  readonly path: string;
  readonly kind: z.infer<typeof BundleOutputKindSchema>;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface RuntimeProgramBuildResult {
  readonly outputs: readonly RuntimeProgramOutput[];
  readonly metafile?: {
    readonly inputs: Readonly<Record<string, unknown>>;
    readonly outputs: Readonly<Record<string, unknown>>;
  };
}

function runtimeBundleCacheRoot(): string {
  return path.join(
    os.tmpdir(),
    `devkit-runtime-bundle-${process.getuid?.() ?? 'shared'}`,
  );
}

export async function runtimeBundleCacheKey(input: {
  program: RuntimeProgramCacheProgramInput;
  graphEntry: string;
  entry: string;
  native: ReturnType<typeof darwinProgramNativePackaging>;
  portableBase: PortableScopeBase | null;
}): Promise<string | null> {
  const minify = input.program.minify === true;
  const nativeAssets: Array<[string, string]> = [...input.native.assets]
    .map((asset): [string, string] => [asset.outputPath, sha256Hex(asset.bytes)])
    .sort(([left], [right]) => left.localeCompare(right));
  const resolvedEntry = path.resolve(input.program.entrypoint);
  const resolvedGraph = path.resolve(input.graphEntry);
  if (input.portableBase !== null) {
    let entrypointSha256: string;
    let graphEntrySha256: string | null = null;
    try {
      entrypointSha256 = sha256Hex(await readFile(resolvedEntry));
      if (resolvedGraph !== resolvedEntry)
        graphEntrySha256 = sha256Hex(await readFile(resolvedGraph));
    } catch {
      // tolerates: missing or unreadable entrypoint before build; caller runs Bun.build directly.
      return null;
    }
    return sha256Hex(
      JSON.stringify({
        v: 2,
        mode: 'portable',
        entrypointBase: path.basename(resolvedEntry),
        inScriptsDir: path.basename(input.portableBase.entryDir) === 'scripts',
        resolutionFingerprint: input.portableBase.resolutionFingerprint,
        entrypointSha256,
        graphEntrySha256,
        entry: input.entry,
        minify: true,
        target: 'bun',
        bun: Bun.version,
        platform: process.platform,
        arch: process.arch,
        nativePlatform: input.native.platform,
        nativeAssets,
      }),
    );
  }
  const inlineFiles: Array<[string, string]> = Object.entries(input.program.files ?? {})
    .map(([file, source]): [string, string] => [path.resolve(file), sha256Hex(source)])
    .sort(([left], [right]) => left.localeCompare(right));
  return sha256Hex(
    JSON.stringify({
      v: 2,
      mode: 'exact',
      entrypoint: resolvedEntry,
      graphEntry: resolvedGraph,
      entry: input.entry,
      minify,
      cwd: minify ? '' : path.resolve(process.cwd()),
      target: 'bun',
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      inlineFiles,
      nativePlatform: input.native.platform,
      nativeAssets,
    }),
  );
}

function cachedRuntimeOutput(
  metadata: {
    path: string;
    kind: RuntimeProgramOutput['kind'];
    size: number;
  },
  bytes: Buffer,
): RuntimeProgramOutput {
  return {
    path: metadata.path,
    kind: metadata.kind,
    size: metadata.size,
    arrayBuffer: async () => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    },
  };
}

async function verifyCachedBundleInputs(
  inputs: readonly BundleCacheInput[],
  portableBase: PortableScopeBase | null,
): Promise<boolean> {
  const resolvedPaths: Array<{ path: string; sha256: string }> = [];
  for (const item of inputs) {
    if (item.scope === 'relative') {
      if (portableBase === null) return false;
      const resolved = resolvePortableInput(portableBase, item.path);
      if (resolved === null) return false;
      resolvedPaths.push({ path: resolved, sha256: item.sha256 });
    } else {
      if (!path.isAbsolute(item.path)) return false;
      resolvedPaths.push({ path: item.path, sha256: item.sha256 });
    }
  }
  for (
    let start = 0;
    start < resolvedPaths.length;
    start += RUNTIME_BUNDLE_CACHE_BATCH_SIZE
  ) {
    const batch = resolvedPaths.slice(start, start + RUNTIME_BUNDLE_CACHE_BATCH_SIZE);
    const verdicts = await Promise.all(
      batch.map(async (item) => {
        try {
          return sha256Hex(await readFile(item.path)) === item.sha256;
        } catch {
          // tolerates: missing or unreadable recorded input; forces a full rebuild on cache miss.
          return false;
        }
      }),
    );
    if (verdicts.some((matched) => !matched)) return false;
  }
  return true;
}

function reconstructPortableMetafile(
  inputs: readonly BundleCacheInput[],
  portableBase: PortableScopeBase,
): RuntimeProgramBuildResult['metafile'] | null {
  const currentCwd = process.cwd();
  const mappedInputs: Record<string, unknown> = {};
  for (const item of inputs) {
    const resolved =
      item.scope === 'relative'
        ? resolvePortableInput(portableBase, item.path)
        : item.path;
    if (resolved === null) return null;
    const key = path.relative(currentCwd, resolved);
    mappedInputs[key === '' ? resolved : key] = {};
  }
  return { inputs: mappedInputs, outputs: {} };
}

function remapCachedMetafile(
  metafile: z.infer<typeof BundleCacheMetadataSchema>['metafile'],
  buildCwd: string,
): RuntimeProgramBuildResult['metafile'] {
  const currentCwd = process.cwd();
  if (buildCwd === currentCwd) return metafile;
  const inputs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metafile.inputs)) {
    const mapped = path.isAbsolute(key)
      ? key
      : path.relative(currentCwd, path.resolve(buildCwd, key));
    inputs[mapped] = value;
  }
  return { ...metafile, inputs };
}

/**
 * Reads a content-verified runtime bundle from the test-run scratch cache.
 * Every recorded input in `metafile.inputs` and the active resolution context must still match
 * before the cached outputs are trusted; any mismatch forces a full rebuild.
 */
export async function readCachedRuntimeBundle(input: {
  cacheKey: string;
  entry: string;
  native: ReturnType<typeof darwinProgramNativePackaging>;
  hasInlineFiles: boolean;
  wantMetafile: boolean;
  portableBase: PortableScopeBase | null;
}): Promise<{
  entry: string;
  native: ReturnType<typeof darwinProgramNativePackaging>;
  result: RuntimeProgramBuildResult;
  executable: RuntimeProgramOutput;
} | null> {
  const entryDir = path.join(runtimeBundleCacheRoot(), input.cacheKey);
  try {
    const raw = await readFile(path.join(entryDir, 'meta.json'), 'utf8');
    const parsed = BundleCacheMetadataSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const meta = parsed.data;
    const expectedResolution = input.portableBase?.resolutionFingerprint ?? null;
    if (meta.resolutionFingerprint !== expectedResolution) return null;
    if (meta.inputs.length === 0 && !input.hasInlineFiles) return null;
    if (!(await verifyCachedBundleInputs(meta.inputs, input.portableBase))) return null;
    const outputs = await Promise.all(
      meta.outputs.map(async (item) => {
        const bytes = await readFile(path.join(entryDir, item.file));
        if (bytes.byteLength !== item.size || sha256Hex(bytes) !== item.digest)
          return null;
        return cachedRuntimeOutput(item, bytes);
      }),
    );
    const verified: RuntimeProgramOutput[] = [];
    for (const output of outputs) {
      if (output === null) return null;
      verified.push(output);
    }
    const executable = verified.find(
      (output) =>
        output.kind === 'entry-point' && output.path.replace(/^\.\//, '') === input.entry,
    );
    if (!executable) return null;
    const resolvedMetafile = input.wantMetafile
      ? input.portableBase !== null
        ? reconstructPortableMetafile(meta.inputs, input.portableBase)
        : remapCachedMetafile(meta.metafile, meta.buildCwd)
      : undefined;
    if (input.wantMetafile && resolvedMetafile === null) return null;
    return {
      entry: input.entry,
      native: input.native,
      result: {
        outputs: verified,
        ...(resolvedMetafile ? { metafile: resolvedMetafile } : {}),
      },
      executable,
    };
  } catch {
    // tolerates: cache miss, corrupt metadata or concurrent replacement; caller rebuilds fresh.
    return null;
  }
}

async function digestMetafileDiskInputs(
  metafileInputs: Readonly<Record<string, unknown>>,
  buildCwd: string,
  inlineFiles: Readonly<Record<string, string>> | undefined,
  portableBase: PortableScopeBase | null,
): Promise<BundleCacheInput[] | null> {
  const inMemory = new Set(
    Object.keys(inlineFiles ?? {}).map((file) => path.resolve(file)),
  );
  const diskPaths = [
    ...new Set(
      Object.keys(metafileInputs)
        .map((file) => path.resolve(buildCwd, file))
        .filter((file) => !inMemory.has(file)),
    ),
  ].sort();
  const entries: BundleCacheInput[] = [];
  for (
    let start = 0;
    start < diskPaths.length;
    start += RUNTIME_BUNDLE_CACHE_BATCH_SIZE
  ) {
    const batch = diskPaths.slice(start, start + RUNTIME_BUNDLE_CACHE_BATCH_SIZE);
    const digests = await Promise.all(
      batch.map(async (file) => {
        try {
          const classified = classifyCacheInputPath(file, portableBase);
          return {
            scope: classified.scope,
            path: classified.path,
            sha256: sha256Hex(await readFile(file)),
          };
        } catch {
          // tolerates: virtual or transient metafile input path; skips caching this build.
          return null;
        }
      }),
    );
    for (const item of digests) {
      if (item === null) return null;
      entries.push(item);
    }
  }
  return entries;
}

/** Removes cached test-run bundles whose source inputs are gone, capping directory footprint. */
async function pruneRuntimeBundleCache(
  cacheRoot: string,
  keepKey: string,
): Promise<void> {
  // tolerates: cache directory not yet present or concurrently removed.
  const names: string[] = await readdir(cacheRoot).catch(() => []);
  const live: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (name === keepKey || name.startsWith('.')) continue;
    const entryDir = path.join(cacheRoot, name);
    try {
      const metaPath = path.join(entryDir, 'meta.json');
      const [metaStat, raw] = await Promise.all([
        stat(metaPath),
        readFile(metaPath, 'utf8'),
      ]);
      const parsed = BundleCacheMetadataSchema.safeParse(JSON.parse(raw));
      const firstAbsoluteInput = parsed.success
        ? parsed.data.inputs.find((item) => item.scope === 'absolute')?.path
        : undefined;
      if (
        !parsed.success ||
        (firstAbsoluteInput !== undefined &&
          !(await Bun.file(firstAbsoluteInput).exists()))
      ) {
        // tolerates: sibling worker already removed the dead cache entry.
        await rm(entryDir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      live.push({ name, mtimeMs: metaStat.mtimeMs });
    } catch {
      // tolerates: concurrent writer or half-removed cache entry; leave untouched unless missing.
    }
  }
  const excess = live.length + 1 - RUNTIME_BUNDLE_CACHE_MAX_ENTRIES;
  if (excess <= 0) return;
  live.sort((left, right) => left.mtimeMs - right.mtimeMs);
  await Promise.all(
    live.slice(0, excess).map((item) =>
      // tolerates: sibling worker already evicted this older cache entry.
      rm(path.join(cacheRoot, item.name), { recursive: true, force: true }).catch(
        () => undefined,
      ),
    ),
  );
}

/** Publishes a freshly built bundle atomically into the test-run cache via temp directory + rename. */
export async function writeCachedRuntimeBundle(input: {
  cacheKey: string;
  program: RuntimeProgramCacheProgramInput;
  result: Bun.BuildOutput;
  portableBase: PortableScopeBase | null;
}): Promise<void> {
  const metafile = input.result.metafile;
  if (!metafile) return;
  const buildCwd = process.cwd();
  if (
    input.portableBase !== null &&
    !isPortableBundleSafe(metafile.inputs, buildCwd, input.portableBase)
  )
    return;
  const diskInputs = await digestMetafileDiskInputs(
    metafile.inputs,
    buildCwd,
    input.program.files,
    input.portableBase,
  );
  if (diskInputs === null) return;
  const cacheRoot = runtimeBundleCacheRoot();
  const entryDir = path.join(cacheRoot, input.cacheKey);
  const tmpDir = path.join(cacheRoot, `.tmp-${process.pid}-${randomUUID()}`);
  let staleDir: string | null = null;
  try {
    await mkdir(path.join(tmpDir, 'outputs'), { recursive: true });
    const outputs: z.infer<typeof BundleCacheMetadataSchema>['outputs'] = [];
    for (let index = 0; index < input.result.outputs.length; index += 1) {
      const output = input.result.outputs[index];
      if (!output) continue;
      const parsedKind = BundleOutputKindSchema.safeParse(output.kind);
      if (!parsedKind.success) return;
      const bytes = Buffer.from(await output.arrayBuffer());
      const file = `outputs/${index}.bin`;
      await writeFile(path.join(tmpDir, file), bytes);
      outputs.push({
        file,
        path: output.path,
        kind: parsedKind.data,
        digest: sha256Hex(bytes),
        size: bytes.byteLength,
      });
    }
    const metadata: z.infer<typeof BundleCacheMetadataSchema> = {
      schema: 'devkit-runtime-bundle-cache/v2',
      buildCwd,
      resolutionFingerprint: input.portableBase?.resolutionFingerprint ?? null,
      inputs: diskInputs,
      outputs,
      metafile:
        input.portableBase !== null
          ? { inputs: {}, outputs: {} }
          : {
              inputs: metafile.inputs,
              outputs: metafile.outputs,
            },
    };
    await writeFile(path.join(tmpDir, 'meta.json'), JSON.stringify(metadata));
    staleDir = path.join(cacheRoot, `.stale-${process.pid}-${randomUUID()}`);
    await rename(entryDir, staleDir).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
      staleDir = null;
    });
    await rename(tmpDir, entryDir).catch((error: unknown) => {
      const code = errnoCodeOf(error);
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
    });
    await pruneRuntimeBundleCache(cacheRoot, input.cacheKey);
  } catch {
    // tolerates: best-effort test-scratch cache publish failure; the fresh build result is already held in memory.
    return;
  } finally {
    // tolerates: cleanup of staging or replaced cache entries already removed by a sibling worker.
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (staleDir !== null)
      // tolerates: cleanup of replaced cache entry already removed by a sibling worker.
      await rm(staleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
