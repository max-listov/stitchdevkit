import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from './bounded-file.ts';
import { type CommandOutcome, commandText, runFiniteCommand } from './command.ts';
import { CommandStartError } from './command-error.ts';
import { workspaceManifestFiles } from './consumer-install-roots.ts';
import { assertConsumerPath } from './consumer-update/paths.ts';
import { PackageSectionsSchema } from './consumer-update/schemas.ts';
import { lstatOrNull } from './fs-presence.ts';
import { isolatedGitEnvironment } from './git-environment.ts';
import { InstalledReleaseRefusal } from './installed-release-refusal.ts';

export const MANIFEST_MAX_BYTES = 1_048_576;
const MAX_STANDALONE_SCAN_DEPTH = 6;
const GIT_ANSWER_MAX_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

const SKIPPED_SCAN_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'Pods',
  'DerivedData',
  'vendor',
]);

export const CANONICAL_RELEASE_BOUNDARY_MANIFESTS: ReadonlySet<string> = new Set([
  'scripts/release/package.json',
  'scripts/releases/package.json',
]);

const ManifestProbeSchema = PackageSectionsSchema.extend({
  name: z.string().optional(),
  private: z.union([z.boolean(), z.string()]).optional(),
  files: z.array(z.string()).optional(),
  workspaces: z
    .union([z.array(z.string()), z.object({ packages: z.array(z.string()) })])
    .optional(),
});

export type ManifestProbe = z.infer<typeof ManifestProbeSchema>;

interface PublishedPackagePayload {
  readonly dir: string;
  readonly files: readonly string[];
}

export interface DiscoveredConsumerManifest {
  readonly file: string;
  readonly relative: string;
  readonly raw: unknown;
  readonly parsed: ManifestProbe | null;
}

/** True when `value` is a non-null, non-array JSON object. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Consumer-relative POSIX path, or `.` when `target` is `root`. */
export function relativePosix(root: string, target: string): string {
  return path.relative(root, target).replaceAll('\\', '/') || '.';
}

export function formatInstallError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function pathPrefixes(relativePath: string): string[] {
  const parts = relativePath.split('/').filter((part) => part.length > 0);
  const prefixes: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    prefixes.push(parts.slice(0, index + 1).join('/'));
  }
  return prefixes;
}

/**
 * Evaluate a package's npm `files` whitelist against a nested manifest's relative POSIX path.
 * Supports directory entries (`template`, `template/`), glob patterns, root entries (`.`, `./`),
 * and `!` negations in declaration order.
 */
function matchesNpmFilesPatterns(
  patterns: readonly string[],
  relativePath: string,
): boolean {
  const prefixes = pathPrefixes(relativePath);
  let included = false;
  for (const rawEntry of patterns) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) continue;
    const negated = trimmed.startsWith('!');
    const body = (negated ? trimmed.slice(1) : trimmed).trim();
    if (body.length === 0) continue;
    const normalized = body.replace(/^(?:\.\/|\/)+/u, '').replace(/\/+$/u, '');
    if (normalized === '' || normalized === '.') {
      included = !negated;
      continue;
    }
    const glob = new Bun.Glob(normalized);
    if (prefixes.some((prefix) => glob.match(prefix))) {
      included = !negated;
    }
  }
  return included;
}

function isPublishedPackagePayloadManifest(
  root: string,
  file: string,
  payloads: readonly PublishedPackagePayload[],
): boolean {
  if (CANONICAL_RELEASE_BOUNDARY_MANIFESTS.has(relativePosix(root, file))) return false;
  for (const payload of payloads) {
    const rel = path.relative(payload.dir, file).replaceAll('\\', '/');
    if (
      rel === '' ||
      rel === 'package.json' ||
      rel.startsWith('..') ||
      path.isAbsolute(rel)
    ) {
      continue;
    }
    if (matchesNpmFilesPatterns(payload.files, rel)) return true;
  }
  return false;
}

function isPublishablePackageWithFiles(
  parsed: ManifestProbe,
): parsed is ManifestProbe & { files: string[] } {
  return (
    parsed.private !== true && parsed.private !== 'true' && Array.isArray(parsed.files)
  );
}

function findEscapingWorkspacePattern(
  workspaces: ManifestProbe['workspaces'],
): string | null {
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? []);
  for (const rawPattern of patterns) {
    const pattern = rawPattern.startsWith('!') ? rawPattern.slice(1) : rawPattern;
    const normalized = pattern.replace(/^\.\//, '');
    if (
      path.isAbsolute(normalized) ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized.includes('/../') ||
      normalized.endsWith('/..')
    ) {
      return rawPattern;
    }
  }
  return null;
}

async function discoverStandaloneManifestFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > MAX_STANDALONE_SCAN_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      /* tolerates: unreadable auxiliary subdirectories outside declared workspaces are skipped during standalone boundary discovery. */
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name === 'package.json' && directory !== root) {
        found.push(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIPPED_SCAN_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const child = path.join(directory, entry.name);
      if ((await lstatOrNull(path.join(child, '.git'))) !== null) continue;
      await walk(child, depth + 1);
    }
  }
  await walk(root, 0);
  return found.sort();
}

/**
 * The files without those Git ignores: a copy of an older release or a scratch checkout kept in an
 * ignored folder is not a part of the project, and a command that updates the project must neither
 * read its manifest nor install into it. A root outside a repository, or a machine without Git, has
 * nothing ignored. A file Git tracks is never ignored, whatever a pattern says of its folder.
 */
async function withoutGitIgnored(
  root: string,
  files: readonly string[],
): Promise<readonly string[]> {
  if (files.length === 0) return files;
  let answered: CommandOutcome;
  try {
    answered = await runFiniteCommand({
      argv: ['git', 'check-ignore', '-z', '--stdin'],
      cwd: root,
      environment: isolatedGitEnvironment(),
      stdin: new TextEncoder().encode(
        files.map((file) => `${relativePosix(root, file)}\0`).join(''),
      ),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: GIT_ANSWER_MAX_BYTES } },
      timeoutMs: GIT_TIMEOUT_MS,
    });
  } catch (cause) {
    if (cause instanceof CommandStartError) return files;
    throw cause;
  }
  /* 0: some are ignored; 1: none is; 128: not a repository. */
  if (answered.exitCode !== 0) return files;
  const ignored = new Set(commandText(answered, 'stdout', { trim: false }).split('\0'));
  return files.filter((file) => !ignored.has(relativePosix(root, file)));
}

async function readManifestEntry(
  root: string,
  file: string,
  relative: string,
  strict: boolean,
): Promise<DiscoveredConsumerManifest> {
  let text: string;
  try {
    await assertConsumerPath(root, file, 'package manifest');
    text = await readBoundedRegularFile(file, MANIFEST_MAX_BYTES);
  } catch (cause) {
    if (strict) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `${relative} cannot be read (${formatInstallError(cause)})`,
      );
    }
    return { file, relative, raw: null, parsed: null };
  }
  try {
    const raw: unknown = JSON.parse(text);
    const parsed = ManifestProbeSchema.safeParse(raw);
    if (!parsed.success && strict) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `${relative} cannot be parsed (${formatInstallError(parsed.error)})`,
      );
    }
    return { file, relative, raw, parsed: parsed.success ? parsed.data : null };
  } catch (cause) {
    if (cause instanceof InstalledReleaseRefusal) throw cause;
    if (strict) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `${relative} cannot be parsed (${formatInstallError(cause)})`,
      );
    }
    return { file, relative, raw: null, parsed: null };
  }
}

/**
 * Discover root, declared workspace and standalone consumer manifests, skipping nested manifests
 * shipped inside a publishable package's `files` payload while preserving `scripts/release(s)`, and
 * standalone ones in folders Git ignores.
 * In `strict` mode unreadable or invalid manifests throw `InstalledReleaseRefusal`; otherwise they
 * are returned with `raw: null` and `parsed: null` so diagnostics still inspect sibling files.
 */
export async function discoverConsumerManifests(
  rootInput: string,
  options: { readonly strict?: boolean } = {},
): Promise<{
  readonly rootMissing: boolean;
  readonly manifests: DiscoveredConsumerManifest[];
}> {
  const strict = options.strict === true;
  const root = path.resolve(rootInput);
  const rootManifest = path.join(root, 'package.json');
  let rootText: string | null = null;
  let rootEntry: DiscoveredConsumerManifest | null = null;
  try {
    rootText = await readBoundedRegularFileOrNull(rootManifest, MANIFEST_MAX_BYTES);
  } catch (cause) {
    if (strict) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `package.json cannot be read (${formatInstallError(cause)})`,
      );
    }
    rootEntry = { file: rootManifest, relative: 'package.json', raw: null, parsed: null };
  }
  if (rootText === null && rootEntry === null && strict) {
    return { rootMissing: true, manifests: [] };
  }

  const rootMissing = rootText === null && rootEntry === null;
  if (rootText !== null) {
    try {
      const raw: unknown = JSON.parse(rootText);
      const parsed = ManifestProbeSchema.safeParse(raw);
      if (!parsed.success && strict) {
        throw new InstalledReleaseRefusal(
          'npm-manifest-unreadable',
          `package.json cannot be parsed (${formatInstallError(parsed.error)})`,
        );
      }
      rootEntry = {
        file: rootManifest,
        relative: 'package.json',
        raw,
        parsed: parsed.success ? parsed.data : null,
      };
    } catch (cause) {
      if (cause instanceof InstalledReleaseRefusal) throw cause;
      if (strict) {
        throw new InstalledReleaseRefusal(
          'npm-manifest-unreadable',
          `package.json cannot be parsed (${formatInstallError(cause)})`,
        );
      }
      rootEntry = {
        file: rootManifest,
        relative: 'package.json',
        raw: null,
        parsed: null,
      };
    }
  }

  const escaping = findEscapingWorkspacePattern(rootEntry?.parsed?.workspaces);
  if (escaping !== null && strict) {
    throw new InstalledReleaseRefusal(
      'npm-manifest-unreadable',
      `package.json workspace pattern "${escaping}" escapes the consumer root`,
    );
  }

  let workspaceFiles: string[] = [];
  if (escaping === null && rootEntry !== null && rootEntry.parsed !== null) {
    try {
      const candidates = await workspaceManifestFiles(root);
      for (const file of candidates) {
        try {
          await assertConsumerPath(root, file, 'workspace manifest');
          workspaceFiles.push(file);
        } catch (cause) {
          // tolerates: non-strict discovery skips an escaping workspace manifest without discarding its siblings.
          if (strict) throw cause;
        }
      }
    } catch (cause) {
      if (strict) {
        if (cause instanceof InstalledReleaseRefusal) throw cause;
        throw new InstalledReleaseRefusal(
          'npm-manifest-unreadable',
          `package.json workspaces cannot be resolved (${formatInstallError(cause)})`,
        );
      }
      workspaceFiles = [];
    }
  }

  const manifests: DiscoveredConsumerManifest[] = [];
  const publishedPayloads: PublishedPackagePayload[] = [];
  const collectPayload = (entry: DiscoveredConsumerManifest) => {
    if (entry.parsed !== null && isPublishablePackageWithFiles(entry.parsed)) {
      publishedPayloads.push({
        dir: path.dirname(entry.file),
        files: entry.parsed.files,
      });
    }
  };

  const knownFiles = new Set<string>(workspaceFiles);
  if (rootEntry !== null) {
    knownFiles.add(rootManifest);
    manifests.push(rootEntry);
    collectPayload(rootEntry);
  }
  for (const file of [...new Set(workspaceFiles)].sort()) {
    if (file === rootManifest) continue;
    const entry = await readManifestEntry(root, file, relativePosix(root, file), strict);
    manifests.push(entry);
    collectPayload(entry);
  }

  const standaloneFiles = await withoutGitIgnored(
    root,
    await discoverStandaloneManifestFiles(root),
  );
  for (const file of standaloneFiles) {
    if (knownFiles.has(file)) continue;
    if (isPublishedPackagePayloadManifest(root, file, publishedPayloads)) continue;
    manifests.push(
      await readManifestEntry(root, file, relativePosix(root, file), strict),
    );
  }

  manifests.sort((left, right) => left.file.localeCompare(right.file));
  return { rootMissing, manifests };
}
