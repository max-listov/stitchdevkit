import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../src/coded-error.ts';
import {
  isMissing,
  lstatOrNull,
  readDirentsOrEmpty,
  statOrNull,
} from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import {
  compilePrivateNamesMatcher,
  findOwnerHomePathInLine,
  loadPrivateNamesFile,
  OWNER_HOME_PATH_EXEMPTION,
  OWNER_HOME_PATH_EXEMPTION_ONLY_LINE,
} from './owner-leaks-patterns.ts';

const GIT_LS_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024;

const SKIP_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'vendor',
  '.tsbuildinfo',
]);

const SKIP_BASENAMES = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

/** Environment variable naming an optional external private-names dictionary file. */
export const DEVKIT_PRIVATE_NAMES_ENV = 'DEVKIT_PRIVATE_NAMES';

const OwnerLeakFindingKindSchema = z.enum(['owner-home-path', 'private-name']);

const OwnerLeakFindingSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive(),
  kind: OwnerLeakFindingKindSchema,
  match: z.string().min(1),
});
type OwnerLeakFinding = z.infer<typeof OwnerLeakFindingSchema>;

const OwnerLeaksReportSchema = z.strictObject({
  schema: z.literal('owner-leaks/v1'),
  status: z.enum(['clean', 'violations']),
  checkedFiles: z.number().int().nonnegative(),
  ownerHomePathEnabled: z.boolean(),
  privatePatternCount: z.number().int().nonnegative(),
  findings: z.array(OwnerLeakFindingSchema),
});
export type OwnerLeaksReport = z.infer<typeof OwnerLeaksReportSchema>;

function shouldSkipRelativePath(relative: string): boolean {
  const normalized = relative.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (segments.some((segment) => SKIP_DIRECTORIES.has(segment))) return true;
  const base = segments[segments.length - 1] ?? '';
  if (SKIP_BASENAMES.has(base) || base.endsWith('.map')) return true;
  return false;
}

function decodeNullSeparated(bytes: Uint8Array): string[] {
  return new TextDecoder('utf-8')
    .decode(bytes)
    .split('\0')
    .filter((entry) => entry.length > 0);
}

async function walkPlainTree(
  root: string,
  relative: string,
  out: string[],
): Promise<void> {
  const current = relative === '' ? root : path.join(root, relative);
  for (const entry of await readDirentsOrEmpty(current)) {
    if (entry.isSymbolicLink() || SKIP_DIRECTORIES.has(entry.name)) continue;
    const next = relative === '' ? entry.name : path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      await walkPlainTree(root, next, out);
    } else if (entry.isFile() && !shouldSkipRelativePath(next)) {
      out.push(next);
    }
  }
}

async function collectCandidateFiles(input: {
  root: string;
  scanRoots?: readonly string[];
  paths?: readonly string[];
}): Promise<string[]> {
  if (input.paths !== undefined) {
    const out: string[] = [];
    for (const raw of input.paths) {
      const resolved = path.resolve(input.root, raw);
      const info = await statOrNull(resolved);
      if (info === null) {
        throw new CodedError(
          'owner-leaks-path-missing',
          `owner-leaks-path-missing: path does not exist: ${raw}`,
        );
      }
      const rel = path.relative(input.root, resolved).replaceAll('\\', '/');
      if (info.isDirectory()) {
        await walkPlainTree(input.root, rel === '.' ? '' : rel, out);
      } else if (info.isFile() && !shouldSkipRelativePath(rel)) {
        out.push(rel);
      }
    }
    return [...new Set(out)].sort();
  }

  const normalizedRoots = (input.scanRoots ?? []).map((entry) =>
    entry.replaceAll('\\', '/').replace(/\/+$/, ''),
  );
  const matchesScanRoots = (rel: string): boolean => {
    if (normalizedRoots.length === 0) return true;
    return normalizedRoots.some(
      (prefix) => prefix === '.' || rel === prefix || rel.startsWith(`${prefix}/`),
    );
  };

  const gitFiles = await gitQuery(
    input.root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    GIT_LS_MAX_OUTPUT_BYTES,
  );
  if (gitFiles !== null) {
    const files: string[] = [];
    for (const rel of decodeNullSeparated(gitFiles)) {
      if (shouldSkipRelativePath(rel) || !matchesScanRoots(rel)) continue;
      const info = await lstatOrNull(path.join(input.root, rel));
      if (info === null || info.isSymbolicLink() || !info.isFile()) continue;
      files.push(rel);
    }
    return files.sort();
  }

  const files: string[] = [];
  if (normalizedRoots.length === 0) {
    await walkPlainTree(input.root, '', files);
  } else {
    for (const scanRoot of normalizedRoots) {
      const target = path.join(input.root, scanRoot);
      const info = await lstatOrNull(target);
      if (info === null || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walkPlainTree(input.root, scanRoot === '.' ? '' : scanRoot, files);
      } else if (info.isFile() && !shouldSkipRelativePath(scanRoot)) {
        files.push(scanRoot);
      }
    }
  }
  return [...new Set(files)].sort();
}

async function readTextIfNotBinary(absolutePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size === 0) return '';
    if (info.size > MAX_TEXT_FILE_BYTES) return null;
    const probeLen = Math.min(BINARY_SNIFF_BYTES, info.size);
    const probe = Buffer.allocUnsafe(probeLen);
    const first = await handle.read(probe, 0, probeLen, 0);
    if (probe.subarray(0, first.bytesRead).includes(0)) return null;
    if (first.bytesRead >= info.size) {
      return probe.subarray(0, first.bytesRead).toString('utf8');
    }
    const buffer = Buffer.allocUnsafe(info.size);
    probe.copy(buffer, 0, 0, first.bytesRead);
    let offset = first.bytesRead;
    while (offset < info.size) {
      const read = await handle.read(buffer, offset, info.size - offset, offset);
      if (read.bytesRead === 0) break;
      if (buffer.subarray(offset, offset + read.bytesRead).includes(0)) return null;
      offset += read.bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Scan repository files for structural owner home paths (`owner-home-path`) and, when an external
 * private-names file is supplied, for private words and `prefix:` substrings (`private-name`).
 */
export async function inspectOwnerLeaks(input: {
  root: string;
  scanRoots?: readonly string[];
  paths?: readonly string[];
  checkOwnerHomePath?: boolean;
  privateNamesFile?: string;
}): Promise<OwnerLeaksReport> {
  const realRoot = await realpath(path.resolve(input.root));
  const checkOwnerHomePath = input.checkOwnerHomePath ?? true;
  const parsedPrivate =
    input.privateNamesFile !== undefined
      ? await loadPrivateNamesFile(path.resolve(input.privateNamesFile))
      : null;
  const privatePatternCount =
    parsedPrivate === null
      ? 0
      : parsedPrivate.words.length + parsedPrivate.prefixes.length;
  const matchPrivate =
    parsedPrivate === null ? null : compilePrivateNamesMatcher(parsedPrivate);

  const files = await collectCandidateFiles({
    root: realRoot,
    ...(input.scanRoots === undefined ? {} : { scanRoots: input.scanRoots }),
    ...(input.paths === undefined ? {} : { paths: input.paths }),
  });

  const findings: OwnerLeakFinding[] = [];
  let checkedFiles = 0;
  for (const rel of files) {
    const text = await readTextIfNotBinary(path.join(realRoot, rel));
    if (text === null) continue;
    checkedFiles += 1;
    const lines = text.split(/\r?\n/);
    const exemptionLines = new Set<number>();
    const usedExemptions = new Set<number>();
    if (checkOwnerHomePath) {
      for (let index = 0; index < lines.length; index += 1) {
        if (OWNER_HOME_PATH_EXEMPTION.test(lines[index] ?? '')) {
          exemptionLines.add(index);
        }
      }
    }
    for (let index = 0; index < lines.length; index += 1) {
      const lineText = lines[index] ?? '';
      if (checkOwnerHomePath) {
        const homeHit = findOwnerHomePathInLine(lineText);
        if (homeHit !== null) {
          if (exemptionLines.has(index)) {
            usedExemptions.add(index);
          } else if (
            index > 0 &&
            exemptionLines.has(index - 1) &&
            OWNER_HOME_PATH_EXEMPTION_ONLY_LINE.test(lines[index - 1] ?? '')
          ) {
            usedExemptions.add(index - 1);
          } else {
            findings.push({
              file: rel,
              line: index + 1,
              kind: 'owner-home-path',
              match: homeHit,
            });
          }
        }
      }
      if (matchPrivate !== null) {
        const privateHit = matchPrivate(lineText);
        if (privateHit !== null) {
          findings.push({
            file: rel,
            line: index + 1,
            kind: 'private-name',
            match: privateHit,
          });
        }
      }
    }
    for (const exemptIndex of exemptionLines) {
      if (!usedExemptions.has(exemptIndex)) {
        findings.push({
          file: rel,
          line: exemptIndex + 1,
          kind: 'owner-home-path',
          match: 'idle owner-home-path: exemption',
        });
      }
    }
  }

  return OwnerLeaksReportSchema.parse({
    schema: 'owner-leaks/v1',
    status: findings.length === 0 ? 'clean' : 'violations',
    checkedFiles,
    ownerHomePathEnabled: checkOwnerHomePath,
    privatePatternCount,
    findings,
  });
}
