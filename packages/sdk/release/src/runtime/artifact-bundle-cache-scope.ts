import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';

const NODE_MODULES_MAX_PORTABLE_ENTRIES = 256;

const MetafileImportRecordSchema = z.object({
  path: z.string().min(1),
  original: z.string().optional(),
  external: z.boolean().optional(),
});

const MetafileInputRecordSchema = z.object({
  imports: z.array(MetafileImportRecordSchema).optional(),
});

export interface PortableScopeBase {
  entryDir: string;
  scopeRoot: string;
  realEntryDir: string;
  realScopeRoot: string;
  resolutionFingerprint: string;
  hasLocalConfig: boolean;
}

interface DirectoryResolutionSnapshot {
  packageJson: string;
  tsconfigJson: string;
  jsconfigJson: string;
  nodeModules: string;
}

function isSharedSystemRoot(dir: string, realTmpDir: string | null): boolean {
  const resolved = path.resolve(dir);
  const parent = path.dirname(resolved);
  if (resolved === parent) return true;
  if (parent === path.dirname(parent)) return true;
  if (resolved === path.resolve(os.tmpdir())) return true;
  if (realTmpDir !== null && resolved === realTmpDir) return true;
  return false;
}

function scopeRootForEntryDir(entryDir: string, realTmpDir: string | null): string {
  const resolved = path.resolve(entryDir);
  if (path.basename(resolved) === 'scripts') {
    const projectDir = path.dirname(resolved);
    if (!isSharedSystemRoot(projectDir, realTmpDir)) return projectDir;
  }
  return resolved;
}

async function digestOptionalFile(filePath: string): Promise<string | null> {
  try {
    return sha256Hex(await readFile(filePath));
  } catch (error) {
    if (isMissing(error)) return 'absent';
    return null;
  }
}

function normalizeSymlinkTarget(
  linkParent: string,
  rawTarget: string,
  scopeRoot: string,
): string {
  const resolved = path.resolve(linkParent, rawTarget);
  if (resolved.startsWith(`${scopeRoot}${path.sep}`))
    return `rel:${path.relative(scopeRoot, resolved)}`;
  return `abs:${resolved}`;
}

async function recordNodeModulesEntry(
  parentDir: string,
  entry: Dirent,
  prefix: string,
  scopeRoot: string,
): Promise<string | null> {
  const label = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
  if (entry.isSymbolicLink()) {
    try {
      const target = normalizeSymlinkTarget(
        parentDir,
        await readlink(path.join(parentDir, entry.name)),
        scopeRoot,
      );
      return `${label}:link:${target}`;
    } catch {
      // tolerates: racing symlink inside node_modules; refuses portable caching.
      return null;
    }
  }
  return `${label}:${entry.isDirectory() ? 'dir' : 'file'}`;
}

async function fingerprintNodeModules(
  dir: string,
  scopeRoot: string,
): Promise<string | null> {
  const nmPath = path.join(dir, 'node_modules');
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(nmPath);
  } catch (error) {
    if (isMissing(error)) return 'absent';
    return null;
  }
  if (stats.isSymbolicLink()) {
    try {
      return `link:${normalizeSymlinkTarget(dir, await readlink(nmPath), scopeRoot)}`;
    } catch {
      // tolerates: unreadable or racing node_modules symlink; refuses portable caching.
      return null;
    }
  }
  if (!stats.isDirectory()) return 'non-dir';
  let entries: Dirent[];
  try {
    entries = await readdir(nmPath, { withFileTypes: true });
  } catch {
    // tolerates: unreadable node_modules directory; refuses portable caching.
    return null;
  }
  if (entries.length > NODE_MODULES_MAX_PORTABLE_ENTRIES) return null;
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const records: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith('@')) {
      const scopeDir = path.join(nmPath, entry.name);
      let scoped: Dirent[];
      try {
        scoped = await readdir(scopeDir, { withFileTypes: true });
      } catch {
        // tolerates: unreadable scoped package directory; refuses portable caching.
        return null;
      }
      scoped.sort((left, right) => left.name.localeCompare(right.name));
      for (const child of scoped) {
        const record = await recordNodeModulesEntry(
          scopeDir,
          child,
          entry.name,
          scopeRoot,
        );
        if (record === null) return null;
        records.push(record);
      }
      continue;
    }
    const record = await recordNodeModulesEntry(nmPath, entry, '', scopeRoot);
    if (record === null) return null;
    records.push(record);
  }
  return `dir:${sha256Hex(records.join('\n'))}`;
}

async function readDirectoryResolutionSnapshot(
  dir: string,
  scopeRoot: string,
): Promise<DirectoryResolutionSnapshot | null> {
  const [packageJson, tsconfigJson, jsconfigJson, nodeModules] = await Promise.all([
    digestOptionalFile(path.join(dir, 'package.json')),
    digestOptionalFile(path.join(dir, 'tsconfig.json')),
    digestOptionalFile(path.join(dir, 'jsconfig.json')),
    fingerprintNodeModules(dir, scopeRoot),
  ]);
  if (
    packageJson === null ||
    tsconfigJson === null ||
    jsconfigJson === null ||
    nodeModules === null
  )
    return null;
  return { packageJson, tsconfigJson, jsconfigJson, nodeModules };
}

function isEmptyResolutionSnapshot(snapshot: DirectoryResolutionSnapshot): boolean {
  return (
    snapshot.packageJson === 'absent' &&
    snapshot.tsconfigJson === 'absent' &&
    snapshot.jsconfigJson === 'absent' &&
    snapshot.nodeModules === 'absent'
  );
}

async function computeResolutionContext(
  entryDir: string,
  scopeRoot: string,
): Promise<{ fingerprint: string; hasLocalConfig: boolean } | null> {
  const localDirs = entryDir === scopeRoot ? [entryDir] : [entryDir, scopeRoot];
  const entries: Array<Record<string, string>> = [];
  let hasLocalConfig = false;
  for (const dir of localDirs) {
    const snapshot = await readDirectoryResolutionSnapshot(dir, scopeRoot);
    if (snapshot === null) return null;
    if (snapshot.tsconfigJson !== 'absent' || snapshot.jsconfigJson !== 'absent')
      hasLocalConfig = true;
    entries.push({ scope: 'local', rel: path.relative(entryDir, dir), ...snapshot });
  }
  let ancestor = path.dirname(scopeRoot);
  for (;;) {
    const snapshot = await readDirectoryResolutionSnapshot(ancestor, scopeRoot);
    if (snapshot === null) return null;
    if (!isEmptyResolutionSnapshot(snapshot))
      entries.push({ scope: 'ancestor', dir: ancestor, ...snapshot });
    const next = path.dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }
  return { fingerprint: sha256Hex(JSON.stringify(entries)), hasLocalConfig };
}

/**
 * Resolves the per-project subtree and module-resolution context for a portable minified cache
 * entry, or `null` when the entrypoint sits directly inside a shared system root (`/`, `/tmp`,
 * `os.tmpdir()`) or its resolution context cannot be read cleanly.
 */
export async function portableScopeBaseFor(
  entrypoint: string,
): Promise<PortableScopeBase | null> {
  const entryDir = path.dirname(path.resolve(entrypoint));
  // tolerates: temporary directory path cannot be resolved via realpath; lexical check still applies.
  const realTmpDir = await realpath(os.tmpdir()).catch(() => null);
  if (isSharedSystemRoot(entryDir, realTmpDir)) return null;
  // tolerates: entrypoint directory missing before build; falls back to lexical directory path.
  const realEntryDir = await realpath(entryDir).catch(() => entryDir);
  if (isSharedSystemRoot(realEntryDir, realTmpDir)) return null;
  const scopeRoot = scopeRootForEntryDir(entryDir, realTmpDir);
  const realScopeRoot = scopeRootForEntryDir(realEntryDir, realTmpDir);
  const context = await computeResolutionContext(entryDir, scopeRoot);
  if (context === null) return null;
  return {
    entryDir,
    scopeRoot,
    realEntryDir,
    realScopeRoot,
    resolutionFingerprint: context.fingerprint,
    hasLocalConfig: context.hasLocalConfig,
  };
}

function isInsidePortableScope(file: string, portableBase: PortableScopeBase): boolean {
  if (file.startsWith(`${portableBase.scopeRoot}${path.sep}`)) return true;
  if (
    portableBase.realScopeRoot !== portableBase.scopeRoot &&
    file.startsWith(`${portableBase.realScopeRoot}${path.sep}`)
  )
    return true;
  return false;
}

/**
 * Refuses portable caching whenever an input inside `scopeRoot` resolves outside `scopeRoot`
 * through a relative specifier (`../...`), subpath `#imports`, or a local tsconfig/jsconfig alias,
 * so sibling temporary projects can never poison one another.
 */
export function isPortableBundleSafe(
  metafileInputs: Readonly<Record<string, unknown>>,
  buildCwd: string,
  portableBase: PortableScopeBase,
): boolean {
  for (const [inputKey, rawMeta] of Object.entries(metafileInputs)) {
    const importerPath = path.resolve(buildCwd, inputKey);
    if (!isInsidePortableScope(importerPath, portableBase)) continue;
    const parsed = MetafileInputRecordSchema.safeParse(rawMeta);
    if (!parsed.success) return false;
    for (const imp of parsed.data.imports ?? []) {
      if (imp.external === true) continue;
      const targetPath = path.resolve(buildCwd, imp.path);
      if (isInsidePortableScope(targetPath, portableBase)) continue;
      if (
        imp.original === undefined ||
        imp.original.startsWith('.') ||
        imp.original.startsWith('#')
      )
        return false;
      if (path.isAbsolute(imp.original)) continue;
      if (
        portableBase.hasLocalConfig &&
        !targetPath.split(path.sep).includes('node_modules')
      )
        return false;
    }
  }
  return true;
}

export function classifyCacheInputPath(
  file: string,
  portableBase: PortableScopeBase | null,
): { scope: 'relative' | 'absolute'; path: string } {
  if (portableBase !== null) {
    const candidates =
      portableBase.realEntryDir === portableBase.entryDir
        ? [{ entryDir: portableBase.entryDir, scopeRoot: portableBase.scopeRoot }]
        : [
            { entryDir: portableBase.entryDir, scopeRoot: portableBase.scopeRoot },
            {
              entryDir: portableBase.realEntryDir,
              scopeRoot: portableBase.realScopeRoot,
            },
          ];
    for (const candidate of candidates) {
      if (file.startsWith(`${candidate.scopeRoot}${path.sep}`)) {
        const rel = path.relative(candidate.entryDir, file);
        if (rel.length > 0 && !path.isAbsolute(rel))
          return { scope: 'relative', path: rel };
      }
    }
  }
  return { scope: 'absolute', path: file };
}

export function resolvePortableInput(
  portableBase: PortableScopeBase,
  relativePath: string,
): string | null {
  if (path.isAbsolute(relativePath)) return null;
  const resolved = path.resolve(portableBase.entryDir, relativePath);
  if (!resolved.startsWith(`${portableBase.scopeRoot}${path.sep}`)) return null;
  return resolved;
}
