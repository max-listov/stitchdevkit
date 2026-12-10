import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  isMissing,
  requireExitZero,
  runFiniteCommand,
  Sha256HexSchema,
} from 'stitchdevkit';
import { z } from 'zod';

/** Schema and manifest filename for a deterministic history-free public source snapshot. */
export const PUBLIC_SOURCE_MANIFEST_FILE = 'SOURCE_MANIFEST.json';
export const PUBLIC_SOURCE_MANIFEST_SCHEMA = 'public-source-manifest/v1';

export const PublicSourceEntrySchema = z.strictObject({
  path: z.string().min(1),
  sha256: Sha256HexSchema,
  bytes: z.number().int().nonnegative(),
  mode: z.enum(['0644', '0755']),
});
export type PublicSourceEntry = z.infer<typeof PublicSourceEntrySchema>;

export const PublicSourceManifestSchema = z.strictObject({
  schema: z.literal(PUBLIC_SOURCE_MANIFEST_SCHEMA),
  fileCount: z.number().int().positive(),
  treeSha256: Sha256HexSchema,
  files: z.array(PublicSourceEntrySchema).min(1),
});
export type PublicSourceManifest = z.infer<typeof PublicSourceManifestSchema>;

const EXCLUDED_TOP_LEVEL = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.tsbuildinfo',
  '.claude',
  '.cursor',
  '.vscode',
]);

const ALLOWED_HIDDEN_ROOT_FILES = new Set([
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.passport.json',
]);

const ALLOWED_HIDDEN_PREFIXES = ['.github/', '.devkit/plugins/'];

const TRANSIENT_SEGMENT =
  /^(?:\.quality-fixture-|\.\d+\.bun-build|\.DS_Store$|Thumbs\.db$)/;

const PUBLIC_SOURCE_FILE_BATCH = 64;

/** Whether a repository-relative POSIX path belongs in a public history-free snapshot. */
export function isIncludedPublicSourcePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized === PUBLIC_SOURCE_MANIFEST_FILE) return false;
  const segments = normalized.split('/');
  const first = segments[0];
  if (!first || EXCLUDED_TOP_LEVEL.has(first)) return false;
  if (first.startsWith('.')) {
    if (segments.length === 1) return ALLOWED_HIDDEN_ROOT_FILES.has(first);
    if (!ALLOWED_HIDDEN_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
      return false;
    }
  }
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (!segment || segment === '..' || segment === '.') return false;
    if (TRANSIENT_SEGMENT.test(segment)) return false;
    if (segment === 'node_modules' || segment === '.git' || segment === '.tsbuildinfo')
      return false;
    if (index > 0 && segment.startsWith('.')) return false;
  }
  return true;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Deterministic SHA-256 over the sorted manifest entries (path, mode, size and digest). */
export function computePublicSourceTreeDigest(
  files: readonly PublicSourceEntry[],
): string {
  const hash = createHash('sha256');
  for (const entry of files) {
    hash.update(`${entry.path}\0${entry.mode}\0${entry.bytes}\0${entry.sha256}\n`);
  }
  return hash.digest('hex');
}

async function listCandidatePaths(repositoryRoot: string): Promise<string[]> {
  const hasGit = await stat(path.join(repositoryRoot, '.git')).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
  if (hasGit) {
    const [listed, deleted] = await Promise.all([
      runFiniteCommand({
        argv: ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        cwd: repositoryRoot,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 64 * 1024 * 1024 } },
        timeoutMs: 60_000,
      }),
      runFiniteCommand({
        argv: ['git', 'ls-files', '--deleted', '-z'],
        cwd: repositoryRoot,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 16 * 1024 * 1024 } },
        timeoutMs: 60_000,
      }),
    ]);
    requireExitZero(listed, 'git ls-files for public source snapshot');
    requireExitZero(deleted, 'git ls-files --deleted for public source snapshot');
    const removed = new Set(
      commandText(deleted, 'stdout', { trim: false }).split('\0').filter(Boolean),
    );
    return commandText(listed, 'stdout', { trim: false })
      .split('\0')
      .filter(
        (entry) =>
          entry.length > 0 && !removed.has(entry) && isIncludedPublicSourcePath(entry),
      )
      .sort();
  }
  return await walkDirectory(repositoryRoot, repositoryRoot);
}

async function walkDirectory(root: string, current: string): Promise<string[]> {
  const found: string[] = [];
  const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    const relative = path.relative(root, full).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      const first = relative.split('/')[0] ?? '';
      if (EXCLUDED_TOP_LEVEL.has(first)) continue;
      if (
        first.startsWith('.') &&
        !ALLOWED_HIDDEN_PREFIXES.some(
          (prefix) =>
            prefix.startsWith(`${relative}/`) || `${relative}/`.startsWith(prefix),
        )
      ) {
        continue;
      }
      if (TRANSIENT_SEGMENT.test(entry.name)) continue;
      found.push(...(await walkDirectory(root, full)));
    } else if (entry.isSymbolicLink()) {
      if (isIncludedPublicSourcePath(relative)) {
        throw new Error(`public-source-symlink-refused: ${relative}`);
      }
    } else if (entry.isFile()) {
      if (isIncludedPublicSourcePath(relative)) found.push(relative);
    } else if (isIncludedPublicSourcePath(relative)) {
      throw new Error(`public-source-unsupported-entry: ${relative}`);
    }
  }
  return found.sort();
}

/** Build a deterministic history-free snapshot at `outputRoot` with `SOURCE_MANIFEST.json`. */
export async function buildPublicSourceSnapshot(input: {
  repositoryRoot: string;
  outputRoot: string;
}): Promise<PublicSourceManifest> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const outputRoot = path.resolve(input.outputRoot);
  const existing = await readdir(outputRoot).catch((error: unknown) => {
    // tolerates: absent output directory, created cleanly on the next line.
    if (isMissing(error)) return [];
    throw error;
  });
  if (existing.length > 0) {
    throw new Error(`public-source-output-not-empty: ${outputRoot}`);
  }
  await mkdir(outputRoot, { recursive: true });

  const candidates = await listCandidatePaths(repositoryRoot);
  const parentDirs = [
    ...new Set(
      candidates.map((relative) => path.dirname(path.join(outputRoot, relative))),
    ),
  ].sort();
  for (const directory of parentDirs) await mkdir(directory, { recursive: true });

  const files: PublicSourceEntry[] = [];
  for (let offset = 0; offset < candidates.length; offset += PUBLIC_SOURCE_FILE_BATCH) {
    const batch = candidates.slice(offset, offset + PUBLIC_SOURCE_FILE_BATCH);
    const outcomes = await Promise.allSettled(
      batch.map(async (relative): Promise<PublicSourceEntry> => {
        const source = path.join(repositoryRoot, relative);
        const info = await lstat(source);
        if (info.isSymbolicLink()) {
          throw new Error(`public-source-symlink-refused: ${relative}`);
        }
        if (!info.isFile()) {
          throw new Error(`public-source-unsupported-entry: ${relative}`);
        }
        const mode: '0644' | '0755' = info.mode & 0o111 ? '0755' : '0644';
        const bytes = await readFile(source);
        const destination = path.join(outputRoot, relative);
        await writeFile(destination, bytes);
        await chmod(destination, mode === '0755' ? 0o755 : 0o644);
        return {
          path: relative,
          sha256: sha256Hex(bytes),
          bytes: bytes.byteLength,
          mode,
        };
      }),
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
      files.push(outcome.value);
    }
  }

  const manifest = PublicSourceManifestSchema.parse({
    schema: PUBLIC_SOURCE_MANIFEST_SCHEMA,
    fileCount: files.length,
    treeSha256: computePublicSourceTreeDigest(files),
    files,
  });
  await writeFile(
    path.join(outputRoot, PUBLIC_SOURCE_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

async function listSnapshotFilesForVerification(
  root: string,
  current: string,
): Promise<string[]> {
  const found: string[] = [];
  for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = path.join(current, entry.name);
    const relative = path.relative(root, full).replaceAll('\\', '/');
    if (entry.isSymbolicLink()) {
      throw new Error(`public-source-verify-symlink: ${relative}`);
    }
    if (entry.isDirectory()) {
      if (relative === '.git') throw new Error('public-source-verify-git-present');
      found.push(...(await listSnapshotFilesForVerification(root, full)));
    } else if (entry.isFile()) {
      if (relative !== PUBLIC_SOURCE_MANIFEST_FILE) found.push(relative);
    } else {
      throw new Error(`public-source-verify-unsupported-entry: ${relative}`);
    }
  }
  return found.sort();
}

/** Verify a history-free snapshot directory against its `SOURCE_MANIFEST.json`. */
export async function verifyPublicSourceSnapshot(input: {
  outputRoot: string;
}): Promise<PublicSourceManifest> {
  const outputRoot = path.resolve(input.outputRoot);
  const manifestPath = path.join(outputRoot, PUBLIC_SOURCE_MANIFEST_FILE);
  const manifest = PublicSourceManifestSchema.parse(
    JSON.parse(await readFile(manifestPath, 'utf8')),
  );
  if (manifest.fileCount !== manifest.files.length) {
    throw new Error('public-source-verify-count-mismatch');
  }
  if (computePublicSourceTreeDigest(manifest.files) !== manifest.treeSha256) {
    throw new Error('public-source-verify-tree-digest-mismatch');
  }

  const actualPaths = await listSnapshotFilesForVerification(outputRoot, outputRoot);
  const expectedPaths = manifest.files.map((entry) => entry.path).sort();
  if (
    actualPaths.length !== expectedPaths.length ||
    actualPaths.some((value, index) => value !== expectedPaths[index])
  ) {
    throw new Error('public-source-verify-file-set-mismatch');
  }

  for (
    let offset = 0;
    offset < manifest.files.length;
    offset += PUBLIC_SOURCE_FILE_BATCH
  ) {
    const batch = manifest.files.slice(offset, offset + PUBLIC_SOURCE_FILE_BATCH);
    const outcomes = await Promise.allSettled(
      batch.map(async (entry) => {
        if (!isIncludedPublicSourcePath(entry.path)) {
          throw new Error(`public-source-verify-forbidden-path: ${entry.path}`);
        }
        const target = path.join(outputRoot, entry.path);
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink()) {
          throw new Error(`public-source-verify-not-regular: ${entry.path}`);
        }
        const actualMode: '0644' | '0755' = info.mode & 0o111 ? '0755' : '0644';
        if (actualMode !== entry.mode) {
          throw new Error(
            `public-source-verify-mode-mismatch: ${entry.path} (${actualMode} !== ${entry.mode})`,
          );
        }
        const bytes = await readFile(target);
        if (bytes.byteLength !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
          throw new Error(`public-source-verify-digest-mismatch: ${entry.path}`);
        }
      }),
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
  }
  return manifest;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const repositoryRoot = path.resolve(import.meta.dir, '..');
  if (args[0] === '--out' && args[1] && args.length === 2) {
    const manifest = await buildPublicSourceSnapshot({
      repositoryRoot,
      outputRoot: path.resolve(args[1]),
    });
    console.log(
      `✓ public source snapshot: ${manifest.fileCount} files, treeSha256 ${manifest.treeSha256}`,
    );
  } else if (args[0] === '--verify' && args[1] && args.length === 2) {
    const manifest = await verifyPublicSourceSnapshot({
      outputRoot: path.resolve(args[1]),
    });
    console.log(
      `✓ public source verified: ${manifest.fileCount} files, treeSha256 ${manifest.treeSha256}`,
    );
  } else {
    console.error('Usage: bun scripts/public-source.ts (--out <dir> | --verify <dir>)');
    process.exit(2);
  }
}
