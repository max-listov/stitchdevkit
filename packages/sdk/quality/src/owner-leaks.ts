import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CodedError } from '../../src/coded-error.ts';
import { lstatOrNull, statOrNull } from '../../src/fs-presence.ts';
import { gitQuery } from './git-query.ts';
import {
  compilePrivateNamesMatcher,
  findOwnerHomePathInLine,
  loadPrivateNamesFile,
  OWNER_HOME_PATH_EXEMPTION,
  OWNER_HOME_PATH_EXEMPTION_ONLY_LINE,
} from './owner-leaks-patterns.ts';
import {
  decodeNullSeparated,
  readTextIfNotBinary,
  shouldSkipRelativePath,
  walkPlainTree,
} from './repository-text.ts';

const GIT_LS_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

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
