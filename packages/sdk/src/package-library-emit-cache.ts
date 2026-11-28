import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from './canonical-json.ts';
import { COMPILER_SLOT_WAIT_LIMIT_MS } from './compiler-admission.ts';
import { fileSha256 } from './file-sha256.ts';
import { clearDeadHold, holderOf, releaseHold, takeHold } from './process-hold.ts';

/**
 * Where a run keeps the libraries it has already compiled, named by everything that decides
 * the compiler's output.
 *
 * A gate packs the same library more than a dozen times — every test that installs the package
 * from a tree of its own compiles it again, 7.6 CPU-seconds each, for bytes that are the same
 * every time. The run names a directory here and the compiler's output for one input is kept
 * once and restored after. Only a run sets it: an ordinary pack, and with it every release,
 * compiles for real, and a test of the pack's determinism clears it so it compares two
 * compilations rather than one compilation and its copy.
 */
export const LIBRARY_EMIT_CACHE_ENVIRONMENT = 'DEVKIT_LIBRARY_EMIT_CACHE';

/** The cache this process may use, or null to compile. An empty value means none. */
export function libraryEmitCacheRoot(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string | null {
  const root = environment[LIBRARY_EMIT_CACHE_ENVIRONMENT];
  return root === undefined || root === '' ? null : root;
}

async function treeDigests(root: string): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    digests.set(path.relative(root, file), await fileSha256(file));
  }
  return digests;
}

/**
 * The nearest lockfile above the package, whose resolved packages supply the declared types the
 * compiler reads; a package with none (a fixture tree) is keyed as having none.
 */
async function lockfileOf(packageRoot: string): Promise<Uint8Array> {
  for (let directory = packageRoot; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, 'bun.lock');
    // tolerates: a directory with no lockfile; the search goes on upward and ends at the root.
    if ((await stat(candidate).catch(() => null))?.isFile()) return readFile(candidate);
    if (path.dirname(directory) === directory)
      return new TextEncoder().encode('no lockfile');
  }
}

/** Every tsconfig the compiler reads for this package: the file and each one it `extends`. */
async function tsconfigChain(file: string, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(file)) return [];
  seen.add(file);
  const source = await readFile(file, 'utf8');
  const parent = /"extends"\s*:\s*"([^"]+)"/.exec(source)?.[1];
  if (!parent) return [source];
  const resolved = parent.startsWith('.')
    ? path.resolve(path.dirname(file), parent)
    : Bun.resolveSync(parent, path.dirname(file));
  return [source, ...(await tsconfigChain(resolved, seen))];
}

/**
 * `package.json` `version` never alters emitted `.js` or `.d.ts` bytes (TypeScript widens JSON
 * `version` to `string`), whereas synthetic-version canary and release-pack tests change only
 * `version` and formatting. Hashing the manifest canonically without `version` lets them reuse
 * the run's compiled library emit while still invalidating on any other manifest change.
 */
async function packageManifestEmitKey(
  filePath: string,
  fallbackDigest: string,
): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return fallbackDigest;
    const withoutVersion = Object.fromEntries(
      Object.entries(parsed).filter(([key]) => key !== 'version'),
    );
    return canonicalDigest(withoutVersion);
  } catch {
    // tolerates: a non-JSON manifest falls back to its raw byte digest.
    return fallbackDigest;
  }
}

/**
 * Everything the output depends on, and the tree as it was before the compiler wrote into it.
 * The emitter's own source and this module's are part of the key, so a change to how it compiles
 * or how it is kept is a new key.
 */
export async function libraryEmitInputs(input: {
  packageRoot: string;
  staged: string;
  compilerManifest: string;
  typesManifest: string;
  threadArguments: readonly string[];
}): Promise<{ key: string; before: Map<string, string> }> {
  const before = await treeDigests(input.staged);
  const hash = createHash('sha256');
  const part = (label: string, value: string | Uint8Array) => {
    hash.update(`${label}\0`);
    hash.update(value);
    hash.update('\0');
  };
  part('emitter', await readFile(path.join(import.meta.dir, 'package-library-emit.ts')));
  part('cache', await readFile(import.meta.path));
  for (const config of await tsconfigChain(path.join(input.packageRoot, 'tsconfig.json')))
    part('tsconfig', config);
  part('lockfile', await lockfileOf(input.packageRoot));
  part('compiler', await readFile(input.compilerManifest));
  part('types', await readFile(input.typesManifest));
  part('threads', input.threadArguments.join(' '));
  for (const [file, digest] of [...before].sort(([a], [b]) => a.localeCompare(b)))
    part(
      `staged:${file}`,
      file === 'package.json'
        ? await packageManifestEmitKey(path.join(input.staged, file), digest)
        : digest,
    );
  return { key: hash.digest('hex'), before };
}

/** Restore a kept output into the staged tree; false when the run has none for this key. */
export async function restoreLibraryEmit(
  cacheRoot: string,
  key: string,
  staged: string,
): Promise<boolean> {
  const kept = path.join(cacheRoot, key);
  // tolerates: a key the run has not kept yet; the answer is to compile, which is what false says.
  if (!(await stat(kept).catch(() => null))?.isDirectory()) return false;
  await cp(kept, staged, { recursive: true, force: true });
  return true;
}

/**
 * Keep what the compiler wrote — every file that is new or changed against the tree before —
 * under the key, published by one rename so a concurrent reader sees all of it or none.
 */
export async function keepLibraryEmit(
  cacheRoot: string,
  key: string,
  staged: string,
  before: Map<string, string>,
): Promise<void> {
  const after = await treeDigests(staged);
  const preparing = path.join(cacheRoot, `${key}.preparing-${process.pid}`);
  await rm(preparing, { recursive: true, force: true });
  await mkdir(preparing, { recursive: true });
  for (const [file, digest] of after) {
    if (before.get(file) === digest) continue;
    await mkdir(path.dirname(path.join(preparing, file)), { recursive: true });
    await cp(path.join(staged, file), path.join(preparing, file));
  }
  await rename(preparing, path.join(cacheRoot, key)).catch(async (error: unknown) => {
    await rm(preparing, { recursive: true, force: true });
    /* A key another worker published first holds the same bytes; any other failure is a failure. */
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
  });
}

/** How long a run waits for another process compiling the same key: slot wait plus emit bound. */
const KEY_HOLD_LIMIT_MS = COMPILER_SLOT_WAIT_LIMIT_MS + 150_000;

/**
 * Compile one key once per run, however many workers miss it at the same moment.
 *
 * Every test that packs the library from the same tree misses the same key, and the gate starts
 * several of them together: each compiled on its own, and three compilers of about 1.3 GB at once
 * took a run past its memory envelope. So the first miss holds the key (`<key>.hold`, made by one
 * `mkdir`), compiles and publishes it; the others wait for the published output and restore it.
 * A hold whose process is gone is taken over, and a hold older than the emitter's own bound stops
 * the wait with a refusal naming it rather than a second compiler.
 */
export async function compileLibraryEmitOnce(input: {
  cacheRoot: string;
  key: string;
  staged: string;
  before: Map<string, string>;
  compile: () => Promise<void>;
}): Promise<void> {
  await mkdir(input.cacheRoot, { recursive: true });
  const hold = path.join(input.cacheRoot, `${input.key}.hold`);
  const started = Date.now();
  for (;;) {
    if (await restoreLibraryEmit(input.cacheRoot, input.key, input.staged)) return;
    if (await takeHold(hold)) {
      try {
        /* Published while this process waited for the hold: nothing left to compile. */
        if (await restoreLibraryEmit(input.cacheRoot, input.key, input.staged)) return;
        await input.compile();
        await keepLibraryEmit(input.cacheRoot, input.key, input.staged, input.before);
        return;
      } finally {
        await releaseHold(hold);
      }
    }
    if (await clearDeadHold(hold)) continue;
    const holder = await holderOf(hold);
    if (Date.now() - started > KEY_HOLD_LIMIT_MS)
      throw new Error(
        `library-emit-hold-expired: ${hold} is held by ${holder ?? 'a process that named no pid'} for more than ${KEY_HOLD_LIMIT_MS / 1000} s and its output was never published`,
      );
    await Bun.sleep(100);
  }
}
