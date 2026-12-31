import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { readBoundedRegularFile } from '../../src/bounded-file.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import {
  checkDocumentBlocks,
  type DocumentBlockFinding,
} from './document-blocks/check.ts';
import { declaredDocumentBlocks } from './document-blocks-declared.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { passedOverFolders } from './repository-files.ts';
import { resolveDocumentationRoots } from './repository-layout.ts';
import { DEFAULT_DOCUMENTATION_ROOTS } from './repository-layout-schema.ts';

/** Upper bound for a single Markdown file scanned for embedded data blocks (16 MiB). */
const MAX_DOCUMENT_FILE_BYTES = 16 * 1024 * 1024;

/** Passed over by name, unless Git has files of the repository in it. */
const IGNORED_DIRECTORIES = new Set(['dist', '.next', 'vendor', '.devkit']);

/** Validation finding tied to a specific Markdown file path. */
export interface DocumentBlockFileFinding extends DocumentBlockFinding {
  readonly file: string;
}

/** Result of scanning one or more Markdown files or documentation roots. */
export interface DocumentBlocksInspectionReport {
  readonly root: string;
  readonly checkedFiles: number;
  readonly findings: DocumentBlockFileFinding[];
}

function toPosixRelative(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  if (relative === '' || relative.startsWith('..')) {
    return absolutePath.split(path.sep).join('/');
  }
  return relative.split(path.sep).join('/');
}

async function collectMarkdownFiles(
  directory: string,
  collected: string[],
  passedOver: (folder: string) => boolean,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new Error(
      `Cannot read documentation directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (passedOver(fullPath)) continue;
      await collectMarkdownFiles(fullPath, collected, passedOver);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      collected.push(fullPath);
    }
  }
}

async function resolveDefaultMarkdownFiles(input: {
  readonly root: string;
  readonly documentationRoots?: readonly string[];
}): Promise<string[]> {
  const passport = await readPassportForCatalog(input.root);
  const layout = passport === null ? null : declaredLayout(passport);
  const declaredDocs =
    input.documentationRoots ?? layout?.documentationRoots ?? DEFAULT_DOCUMENTATION_ROOTS;
  const resolved = await resolveDocumentationRoots(input.root, declaredDocs);
  const passedOver = await passedOverFolders(input.root, IGNORED_DIRECTORIES);
  const files: string[] = [];
  for (const docRoot of resolved.roots) {
    const absolute = path.resolve(input.root, docRoot);
    const stat = await lstatOrNull(absolute);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    await collectMarkdownFiles(absolute, files, passedOver);
  }
  return [...new Set(files)].sort();
}

/** Format one file-bound document block finding for terminal diagnostics (`file:line lang — message`). */
export function formatDocumentBlockFinding(finding: DocumentBlockFileFinding): string {
  return `${finding.file}:${finding.line} ${finding.lang} — ${finding.message}`;
}

/**
 * Scan Markdown documents under explicit file/directory targets or a repository's documentation roots
 * and validate every built-in document data block, any retired `base-*` fence (always refused), and
 * `extraSchemas`, which are the ones the repository's passport declares unless given.
 */
export async function inspectDocumentBlocks(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
  readonly extraSchemas?: Readonly<Record<string, z.ZodType>>;
}): Promise<DocumentBlocksInspectionReport> {
  const root = path.resolve(input.root);
  const extraSchemas =
    input.extraSchemas ??
    (await declaredDocumentBlocks(root, await readPassportForCatalog(root)));
  const files: string[] = [];

  if (input.targets !== undefined && input.targets.length > 0) {
    for (const rawTarget of input.targets) {
      const resolved = path.resolve(root, rawTarget);
      const stat = await lstatOrNull(resolved);
      if (stat === null) {
        throw new Error(`doc-blocks path does not exist: ${rawTarget}`);
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`doc-blocks refuses symbolic link target: ${rawTarget}`);
      }
      if (stat.isFile()) {
        files.push(resolved);
      } else if (stat.isDirectory()) {
        if (resolved === root) {
          files.push(
            ...(await resolveDefaultMarkdownFiles({
              root,
              ...(input.documentationRoots !== undefined
                ? { documentationRoots: input.documentationRoots }
                : {}),
            })),
          );
        } else {
          await collectMarkdownFiles(
            resolved,
            files,
            await passedOverFolders(root, IGNORED_DIRECTORIES),
          );
        }
      }
    }
  } else {
    files.push(
      ...(await resolveDefaultMarkdownFiles({
        root,
        ...(input.documentationRoots !== undefined
          ? { documentationRoots: input.documentationRoots }
          : {}),
      })),
    );
  }

  const uniqueFiles = [...new Set(files)].sort();
  const findings: DocumentBlockFileFinding[] = [];

  for (const file of uniqueFiles) {
    const stat = await lstatOrNull(file);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      continue;
    }
    const content = await readBoundedRegularFile(file, MAX_DOCUMENT_FILE_BYTES);
    const fileFindings = checkDocumentBlocks(content, extraSchemas);
    if (fileFindings.length === 0) continue;
    const displayPath = toPosixRelative(root, file);
    for (const finding of fileFindings) {
      findings.push({
        file: displayPath,
        line: finding.line,
        lang: finding.lang,
        message: finding.message,
      });
    }
  }

  return {
    root,
    checkedFiles: uniqueFiles.length,
    findings,
  };
}
