import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectNativeArtifact } from 'stitchkit/files/packaging';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { darwinProgramNativePackaging } from '../../../src/darwin-native-packaging.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { programStitchkitRefusal } from '../../../src/program-stitchkit.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  type RuntimeProgramBuildResult,
  type RuntimeProgramOutput,
  readCachedRuntimeBundle,
  runtimeBundleCacheKey,
  writeCachedRuntimeBundle,
} from './artifact-bundle-cache.ts';
import { portableScopeBaseFor } from './artifact-bundle-cache-scope.ts';

export const RUNTIME_OUTPUTS = 'runtime-outputs.tsv';
const RelativeFile = z
  .string()
  .regex(/^[a-zA-Z0-9._/-]+$/)
  .refine(
    (name) =>
      !path.posix.isAbsolute(name) &&
      name.split('/').every((part) => part && part !== '.' && part !== '..'),
  );
const OutputRow = z.strictObject({
  entry: RelativeFile,
  digest: Sha256HexSchema,
  file: RelativeFile,
});
type OutputRow = z.infer<typeof OutputRow>;

function runtimeProgramNaming(entry: string) {
  return {
    entry,
    chunk: 'runtime-assets/[name]-[hash].[ext]',
    asset: 'runtime-assets/[name]-[hash].[ext]',
  };
}

function digest(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

async function physicalRuntimeRoot(root: string): Promise<string> {
  const status = await lstat(root);
  if (!status.isDirectory() || status.isSymbolicLink())
    throw new Error('Runtime root refused');
  return realpath(root);
}

async function runtimeBytes(root: string, file: string, limit: number): Promise<Buffer> {
  let parent = await physicalRuntimeRoot(root);
  for (const part of file.split('/').slice(0, -1)) {
    parent = path.join(parent, part);
    const directory = await lstat(parent);
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error('Runtime output directory refused');
  }
  const source = path.join(await physicalRuntimeRoot(root), file);
  const status = await lstat(source);
  if (!status.isFile() || status.isSymbolicLink())
    throw new Error('Runtime output must be a regular file');
  const handle = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat();
    if (status.dev !== before.dev || status.ino !== before.ino)
      throw new Error('Runtime output changed while opening');
    if (!before.isFile() || before.size > limit)
      throw new Error('Runtime output byte budget exceeded');
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const bytes = Buffer.alloc(Math.min(64 * 1024, limit - size + 1));
      const read = await handle.read(bytes, 0, bytes.byteLength, size);
      if (read.bytesRead === 0) break;
      size += read.bytesRead;
      if (size > limit) throw new Error('Runtime output byte budget exceeded');
      chunks.push(bytes.subarray(0, read.bytesRead));
    }
    const after = await handle.stat();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      size !== after.size
    )
      throw new Error('Runtime output changed while reading');
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

export async function readRuntimeOutputs(root: string): Promise<OutputRow[]> {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(
    await runtimeBytes(root, RUNTIME_OUTPUTS, 128 * 1024),
  );
  const rows = text
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [entry, hash, file, extra] = line.split('\t');
      if (extra !== undefined) throw new Error('Runtime output inventory shape refused');
      return OutputRow.parse({ entry, digest: hash, file });
    });
  if (rows.length === 0 || rows.length > 512)
    throw new Error('Runtime output row budget exceeded');
  const pairs = new Set<string>();
  const files = new Map<string, string>();
  for (const row of rows) {
    const pair = `${row.entry}\t${row.file}`;
    if (pairs.has(pair) || (files.has(row.file) && files.get(row.file) !== row.digest))
      throw new Error('Runtime output inventory collision refused');
    if (row.file === RUNTIME_OUTPUTS)
      throw new Error('Runtime output inventory cannot name itself');
    pairs.add(pair);
    files.set(row.file, row.digest);
  }
  for (const entry of new Set(rows.map((row) => row.entry)))
    if (!pairs.has(`${entry}\t${entry}`))
      throw new Error('Runtime entrypoint inventory missing');
  return rows;
}

async function writeRuntimeOutputs(root: string, rows: OutputRow[]) {
  const sorted = rows.sort(
    (left, right) =>
      left.entry.localeCompare(right.entry) || left.file.localeCompare(right.file),
  );
  await writeFile(
    path.join(root, RUNTIME_OUTPUTS),
    `${sorted.map((row) => `${row.entry}\t${row.digest}\t${row.file}`).join('\n')}\n`,
  );
}

interface RuntimeProgramInput {
  entrypoint: string;
  /**
   * Sources the bundler reads from memory, by path: an entrypoint DevKit generates is built where
   * it would lie without being written into the project.
   */
  files?: Readonly<Record<string, string>>;
  /**
   * The file on disk the program's imports start at, when `entrypoint` is one of `files`: where
   * its StitchKit is looked for and its graph is walked. The entrypoint itself by default.
   */
  graphEntry?: string;
  entry: string;
  plugins?: Bun.BunPlugin[];
  minify?: boolean;
  splitting?: boolean;
  metafile?: boolean;
  /** Declared release targets; Darwin `.node` addons are omitted only when every target is strictly Linux. */
  targets?: readonly string[];
}

/**
 * Resolves each in-memory source to itself, ahead of every other plugin. Bun 1.4.5 reads `files`
 * for an entrypoint only while no plugin's `onResolve` matches it; StitchKit's native packaging
 * matches every specifier (`/./`) and declines, and the bundler then looks for the entrypoint on
 * disk, where a generated one is not (`ModuleNotFound ... (entry point)`).
 */
function inMemorySources(files: Readonly<Record<string, string>>): Bun.BunPlugin {
  const paths = new Set(Object.keys(files));
  return {
    name: 'stitchdevkit-in-memory-sources',
    setup(build) {
      build.onResolve({ filter: /./ }, (args) =>
        paths.has(args.path) ? { path: args.path } : undefined,
      );
    },
  };
}

function describeBundleFailure(logs: readonly unknown[], fallback: string): string {
  const details = logs
    .map((entry) => {
      if (entry instanceof Error) return entry.message;
      if (typeof entry === 'object' && entry !== null && 'message' in entry) {
        const text = Reflect.get(entry, 'message');
        if (typeof text === 'string' && text.trim().length > 0) return text;
      }
      return typeof entry === 'string' ? entry : '';
    })
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (details.length === 0) return fallback;
  const summary = details.slice(0, 3).join('; ');
  return summary.includes(fallback) ? summary : `${fallback}: ${summary}`;
}

/**
 * The one compilation of a runtime program: its own StitchKit's Darwin packaging and the shared
 * naming. Whatever states the bytes of a program (its build, a digest of the runner a hosted
 * gate attests) compiles it here, so the two cannot describe different files.
 */
export async function bundleRuntimeProgram(input: RuntimeProgramInput): Promise<{
  entry: string;
  native: ReturnType<typeof darwinProgramNativePackaging>;
  result: RuntimeProgramBuildResult;
  executable: RuntimeProgramOutput;
}> {
  const entry = RelativeFile.parse(input.entry);
  const graphEntry = input.graphEntry ?? input.entrypoint;
  const native = darwinProgramNativePackaging({
    entrypoint: graphEntry,
    entryPath: entry,
    directory: 'runtime-assets',
    ...(input.targets === undefined ? {} : { targets: input.targets }),
  });
  const useCache =
    Bun.env.DEVKIT_TEST_SCRATCH_OWNED === '1' && (input.plugins?.length ?? 0) === 0;
  const candidatePortableBase =
    useCache && input.minify === true
      ? await portableScopeBaseFor(input.entrypoint)
      : null;
  const cacheEntry = useCache
    ? await runtimeBundleCacheKey({
        program: input,
        graphEntry,
        entry,
        native,
        portableBase: candidatePortableBase,
      })
    : null;
  if (cacheEntry !== null) {
    const cached = await readCachedRuntimeBundle({
      cacheKey: cacheEntry.key,
      entry,
      native,
      hasInlineFiles: input.files !== undefined,
      wantMetafile: input.metafile === true,
      portableBase: cacheEntry.portableBase,
    });
    if (cached !== null) return cached;
  }
  const failed = async (logs: unknown[], message: string, cause?: unknown) =>
    new AggregateError(
      logs,
      (await programStitchkitRefusal(graphEntry)) ?? describeBundleFailure(logs, message),
      cause === undefined ? undefined : { cause },
    );
  const result = await Bun.build({
    entrypoints: [input.entrypoint],
    ...(input.files === undefined ? {} : { files: { ...input.files } }),
    target: 'bun',
    naming: runtimeProgramNaming(entry),
    ...(input.minify === undefined ? {} : { minify: input.minify }),
    ...(input.splitting === undefined ? {} : { splitting: input.splitting }),
    ...(useCache || input.metafile === true
      ? { metafile: true }
      : input.metafile === false
        ? { metafile: false }
        : {}),
    plugins: [
      ...(input.files === undefined ? [] : [inMemorySources(input.files)]),
      native.plugin,
      ...(input.plugins ?? []),
    ],
  }).catch(async (error: unknown) => {
    /* The bundler throws its diagnostics as one AggregateError rather than returning them. */
    if (!(error instanceof AggregateError)) throw error;
    throw await failed(error.errors, error.message, error);
  });
  if (!result.success) throw await failed(result.logs, 'Runtime program build failed');
  const executable = result.outputs.find(
    (output) =>
      output.kind === 'entry-point' && output.path.replace(/^\.\//, '') === entry,
  );
  if (!executable) throw new Error('Runtime program entrypoint output missing');
  if (cacheEntry !== null)
    await writeCachedRuntimeBundle({
      cacheKey: cacheEntry.key,
      program: input,
      result,
      portableBase: cacheEntry.portableBase,
    });
  return { entry, native, result, executable };
}

/** Every output belongs to a named entrypoint; only the public builder defines its closure. */
export async function buildRuntimeProgram(
  input: RuntimeProgramInput & { root: string },
): Promise<void> {
  const { entry, native, result } = await bundleRuntimeProgram(input);
  /* The bundler's files and the verified Darwin companions are one output set. */
  await installRuntimeOutputs(input.root, entry, [
    ...result.outputs.map((output) => ({
      path: output.path,
      size: output.size,
      read: async () => Buffer.from(await output.arrayBuffer()),
    })),
    ...native.assets.map((asset) => ({
      path: asset.outputPath,
      size: asset.bytes.byteLength,
      read: async () => Buffer.from(asset.bytes),
    })),
  ]);
}

/**
 * Install a program another root already built and verified: its files and its inventory rows, with
 * the same collision and budget refusals as a build. A process that writes the same program into
 * many artifacts builds it once.
 */
export async function copyRuntimeProgram(input: {
  from: string;
  root: string;
  entry: string;
}): Promise<void> {
  const rows = await verifyRuntimeProgram({ root: input.from, entry: input.entry });
  await installRuntimeOutputs(
    input.root,
    input.entry,
    await Promise.all(
      rows.map(async (row) => {
        const bytes = await runtimeBytes(input.from, row.file, 64 * 1024 * 1024);
        return { path: row.file, size: bytes.byteLength, read: async () => bytes };
      }),
    ),
  );
}

async function installRuntimeOutputs(
  root: string,
  entry: string,
  outputs: readonly { path: string; size: number; read: () => Promise<Buffer> }[],
): Promise<void> {
  await mkdir(root, { recursive: true });
  await physicalRuntimeRoot(root);
  let rows: OutputRow[] = [];
  try {
    rows = await readRuntimeOutputs(root);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (rows.some((row) => row.entry === entry))
    throw new Error('Runtime program is already built');
  if (rows.length + outputs.length > 512)
    throw new Error('Runtime output row budget exceeded');
  if (
    outputs.some((output) => output.size > 64 * 1024 * 1024) ||
    outputs.reduce((total, output) => total + output.size, 0) > 128 * 1024 * 1024
  )
    throw new Error('Runtime output byte budget exceeded');
  const emitted = new Map<string, string>();
  for (const output of outputs) {
    const file = RelativeFile.parse(output.path.replace(/^\.\//, ''));
    const bytes = await output.read();
    const hash = digest(bytes);
    const previous = emitted.get(file);
    if (previous !== undefined) {
      if (previous !== hash) throw new Error(`Runtime output collision refused: ${file}`);
      continue;
    }
    const destination = path.join(root, file);
    try {
      const existing = await lstat(destination);
      if (
        !existing.isFile() ||
        existing.isSymbolicLink() ||
        digest(await runtimeBytes(root, file, 64 * 1024 * 1024)) !== hash
      )
        throw new Error(`Runtime output collision refused: ${file}`);
    } catch (error) {
      if (!isMissing(error)) throw error;
      let parent = await physicalRuntimeRoot(root);
      for (const part of file.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        await mkdir(parent).catch((cause) => {
          if (!(cause instanceof Error && 'code' in cause && cause.code === 'EEXIST'))
            throw cause;
        });
        const directory = await lstat(parent);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw new Error('Runtime output directory refused');
      }
      await writeFile(destination, bytes, { flag: 'wx' });
    }
    emitted.set(file, hash);
    rows.push({ entry, file, digest: hash });
  }
  await writeRuntimeOutputs(root, rows);
}

export async function runtimeArtifactFiles(root: string): Promise<string[]> {
  return [
    ...new Set([
      RUNTIME_OUTPUTS,
      ...(await readRuntimeOutputs(root)).map((row) => row.file),
    ]),
  ].sort();
}

export async function verifyRuntimeProgram(input: {
  root: string;
  entry: string;
}): Promise<OutputRow[]> {
  const rows = (await readRuntimeOutputs(input.root)).filter(
    (row) => row.entry === input.entry,
  );
  if (!rows.some((row) => row.file === input.entry))
    throw new Error('Runtime entrypoint inventory missing');
  let remaining = 128 * 1024 * 1024;
  for (const row of rows) {
    const bytes = await runtimeBytes(
      input.root,
      row.file,
      Math.min(remaining, 64 * 1024 * 1024),
    );
    remaining -= bytes.byteLength;
    if (digest(bytes) !== row.digest)
      throw new Error(`Runtime output integrity refused: ${row.file}`);
    /*
     * One unpackaged Darwin loader is enough for a call to refuse on macOS at run time, so a
     * program that carries one is not a program. Artifacts built before the loader marker existed
     * read as carrying no loader and stay valid.
     */
    if (/\.[cm]?js$/.test(row.file) && inspectNativeArtifact(bytes) === 'unpackaged')
      throw new Error(
        `runtime-program-native-unpackaged: ${row.file} carries a StitchKit Darwin loader that no packaging plugin wrote, so its native calls refuse on macOS; build the program with buildRuntimeProgram`,
      );
  }
  return rows;
}

/** Retained observers keep their own verified entrypoint and every builder sidecar. */
export async function retainRuntimeProgram(input: {
  source: string;
  root: string;
  entry: string;
  retainedEntry: string;
}) {
  const rows = await verifyRuntimeProgram({ root: input.source, entry: input.entry });
  const retained = [];
  for (const row of rows) {
    const source = path.join(input.source, row.file);
    const file =
      row.file === input.entry ? RelativeFile.parse(input.retainedEntry) : row.file;
    await mkdir(path.dirname(path.join(input.root, file)), { recursive: true });
    await copyFile(source, path.join(input.root, file));
    retained.push({ ...row, entry: input.retainedEntry, file });
  }
  await writeRuntimeOutputs(input.root, retained);
  await verifyRuntimeProgram({ root: input.root, entry: input.retainedEntry });
}
