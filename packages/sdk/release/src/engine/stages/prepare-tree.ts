import { constants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { fileSha256 } from '../../../../src/file-sha256.ts';
import { isMissing, lstatOrNull, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import type { GateCreatedOutputEvidence } from './prepare-types.ts';

function assertLexicalDescendant(root: string, target: string, label: string): void {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes its release root`);
  }
}

export async function assertDirectoryChain(
  root: string,
  targetParent: string,
): Promise<void> {
  assertLexicalDescendant(root, path.join(targetParent, '.boundary'), 'Output path');
  const relative = path.relative(root, targetParent);
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const entry = await lstatOrNull(current);
    if (!entry) return;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Output parent is not a direct directory: ${current}`);
    }
  }
}

/**
 * The copy of a reused output anchors every step to an open directory descriptor through
 * `/proc/self/fd`, so that a path swapped for a link between two steps cannot redirect it. Only
 * Linux has that namespace. Elsewhere the copy is refused by name, before the first byte of it, and
 * never attempted through paths that could be swapped.
 */
export function assertAnchoredCopySupported(
  platform: NodeJS.Platform = process.platform,
): void {
  const refusal = anchoredCopyRefusal(platform);
  if (refusal) throw new Error(`${refusal.refusal}: ${refusal.detail}`);
}

/** Why a reused output cannot be copied on this platform, or `null` where it can; the capability says the same. */
export function anchoredCopyRefusal(
  platform: NodeJS.Platform,
): { refusal: 'reused-output-copy-unsupported-platform'; detail: string } | null {
  return platform === 'linux'
    ? null
    : {
        refusal: 'reused-output-copy-unsupported-platform',
        detail: `copying a reused output anchors each step to /proc/self/fd, which ${platform} does not have; release the changed components with a full plan`,
      };
}

export async function openDirectoryChain(
  root: string,
  targetParent: string,
): Promise<FileHandle> {
  assertLexicalDescendant(root, path.join(targetParent, '.boundary'), 'Output path');
  const relative = path.relative(root, targetParent);
  let directory = await open(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    for (const component of relative.split(path.sep).filter(Boolean)) {
      const anchored = `/proc/self/fd/${directory.fd}/${component}`;
      const next = await open(
        anchored,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      ).catch(async (error: unknown) => {
        if (!isMissing(error)) {
          throw error;
        }
        await mkdir(anchored);
        return open(
          anchored,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
      });
      await directory.close();
      directory = next;
    }
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

export async function assertReusableTreeSafe(
  releaseRoot: string,
  source: string,
  rootEntry = true,
  declaredRuntimeStateLinks: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  assertLexicalDescendant(releaseRoot, source, 'Reusable output');
  const entry = await lstat(source);
  if (entry.isSymbolicLink()) {
    if (rootEntry) throw new Error('Reusable output root must not be a symlink');
    const link = await readlink(source);
    if (path.isAbsolute(link))
      throw new Error('Reusable output contains an absolute symlink');
    const target = path.resolve(path.dirname(source), link);
    const declaredTarget = declaredRuntimeStateLinks.get(source);
    if (declaredTarget) {
      if (target !== declaredTarget) {
        throw new Error('Declared runtime state link target was substituted');
      }
      const [resolvedTarget, resolvedDeclaredTarget] = await Promise.all([
        orNullWhenAbsent(() => realpath(source)),
        orNullWhenAbsent(() => realpath(declaredTarget)),
      ]);
      if (
        !resolvedTarget ||
        !resolvedDeclaredTarget ||
        resolvedTarget !== resolvedDeclaredTarget
      ) {
        throw new Error('Declared runtime state link target was substituted');
      }
      return;
    }
    const relative = path.relative(releaseRoot, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Reusable output symlink escapes its release root');
    }
    const resolvedTarget = await orNullWhenAbsent(() => realpath(source));
    if (!resolvedTarget) {
      throw new Error('Reusable output contains a dangling symlink');
    }
    const resolvedRelative = path.relative(releaseRoot, resolvedTarget);
    if (
      resolvedRelative === '..' ||
      resolvedRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(resolvedRelative)
    ) {
      throw new Error('Reusable output symlink chain escapes its release root');
    }
    return;
  }
  if (!entry.isDirectory()) return;
  for (const child of await readdir(source)) {
    await assertReusableTreeSafe(
      releaseRoot,
      path.join(source, child),
      false,
      declaredRuntimeStateLinks,
    );
  }
}

export async function reusableTreeDigest(
  source: string,
  omittedRelativePaths: ReadonlySet<string> = new Set(),
): Promise<string> {
  const entries: Array<{
    path: string;
    kind: 'directory' | 'file' | 'symlink';
    mode: number;
    payloadSha256: string | null;
  }> = [];
  const visit = async (current: string, relative: string): Promise<void> => {
    if (omittedRelativePaths.has(relative)) return;
    const entry = await lstat(current);
    const kind = entry.isDirectory()
      ? 'directory'
      : entry.isFile()
        ? 'file'
        : entry.isSymbolicLink()
          ? 'symlink'
          : 'unsupported';
    if (kind === 'unsupported') {
      throw new Error(`Reusable output contains an unsupported entry: ${relative}`);
    }
    if (kind === 'file') {
      entries.push({
        path: relative,
        kind,
        mode: entry.mode,
        payloadSha256: await fileSha256(current),
      });
      return;
    }
    if (kind === 'symlink') {
      entries.push({
        path: relative,
        kind,
        mode: entry.mode,
        payloadSha256: sha256Hex(await readlink(current)),
      });
      return;
    }
    entries.push({ path: relative, kind, mode: entry.mode, payloadSha256: null });
    for (const child of (await readdir(current)).sort()) {
      await visit(path.join(current, child), path.join(relative, child));
    }
  };
  await visit(source, '.');
  return sha256Hex(JSON.stringify(entries));
}

export async function captureGateCreatedOutput(
  releaseRoot: string,
  output: string,
): Promise<GateCreatedOutputEvidence | null> {
  const target = path.join(releaseRoot, output);
  await assertDirectoryChain(releaseRoot, path.dirname(target));
  const entry = await lstatOrNull(target);
  return entry
    ? {
        output,
        dev: entry.dev,
        ino: entry.ino,
        mode: entry.mode,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
      }
    : null;
}
