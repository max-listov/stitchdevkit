import type { Dirent } from 'node:fs';
import { copyFile, mkdir, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFile } from '../../src/bounded-file.ts';
import { CodedError } from '../../src/coded-error.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import {
  DOCUMENT_MEDIA_EXTENSIONS,
  type DocumentMediaRef,
  documentAssetsDirOf,
  documentMediaOf,
  documentRelativePath,
  type ResolveDocumentMediaOptions,
  resolveDocumentMedia,
} from './document-media/contract.ts';
import {
  type DocumentLink,
  documentLinks,
  documentMediaMentions,
  documentMediaMoments,
  isDocumentMediaMoment,
} from './document-media/mentions.ts';
import { mediaTimeProblem } from './document-media-length.ts';
import { mediaBytesMatch } from './media-signature.ts';
import { readPassportForCatalog } from './passport.ts';
import { declaredLayout } from './passport-content.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { resolveDocumentationRoots } from './repository-layout.ts';
import { DEFAULT_DOCUMENTATION_ROOTS } from './repository-layout-schema.ts';

const MAX_DOCUMENT_FILE_BYTES = 16 * 1024 * 1024;
const MEDIA_SNIFF_BYTES = 64;
const IGNORED_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  'vendor',
  '.devkit',
]);

/** Refusal thrown when `devkit doc attach` or document media inspection receives invalid inputs. */
export class DocumentMediaError extends CodedError<string> {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'DocumentMediaError';
  }
}

/** One document media finding tied to a Markdown file and line number. */
export interface DocumentMediaFileFinding {
  readonly file: string;
  readonly line: number;
  readonly src: string;
  readonly message: string;
}

/** One broken or escaping local Markdown link finding tied to a file and line number. */
export interface DocumentLinkFileFinding {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly message: string;
}

/** Optional viewer-owned static media folder checked alongside repository media. */
export interface DocumentMediaDiskOptions extends ResolveDocumentMediaOptions {
  readonly publicRoot?: string;
}

/** Result of inspecting inline Markdown media across files or documentation roots. */
export interface DocumentMediaInspectionReport {
  readonly root: string;
  readonly checkedFiles: number;
  readonly findings: DocumentMediaFileFinding[];
}

/** Result of inspecting local Markdown links across files or documentation roots. */
export interface DocumentLinksInspectionReport {
  readonly root: string;
  readonly checkedFiles: number;
  readonly findings: DocumentLinkFileFinding[];
}

/** One file attached into `<docs>/assets/<doc-slug>/` by `attachDocumentMedia`. */
export interface AttachedDocumentMedia {
  readonly file: string;
  readonly path: string;
  readonly markdown: string;
  readonly reused: boolean;
}

/** Result returned by `attachDocumentMedia`. */
export interface AttachDocumentMediaResult {
  readonly doc: string;
  readonly dir: string;
  readonly attached: AttachedDocumentMedia[];
  readonly markdown: string;
}

function toPosixRelative(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  if (relative === '' || relative.startsWith('..')) {
    return absolutePath.split(path.sep).join('/');
  }
  return relative.split(path.sep).join('/');
}

function formatByteCeiling(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}

async function readLeadingBytes(filePath: string, limit: number): Promise<Uint8Array> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = new Uint8Array(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function isInsideRealRoot(
  rootAbsolute: string,
  targetAbsolute: string,
): Promise<boolean> {
  const [realRoot, realTarget] = await Promise.all([
    // tolerates: missing or unreadable root/target is treated as outside containment.
    realpath(rootAbsolute).catch(() => null),
    // tolerates: missing or unreadable root/target is treated as outside containment.
    realpath(targetAbsolute).catch(() => null),
  ]);
  if (realRoot === null || realTarget === null) return false;
  const rel = path.relative(realRoot, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function mediaFileProblem(
  absolute: string,
  ext: string,
  maxBytes: number,
  containmentRoot?: string,
): Promise<string | null> {
  const info = await lstatOrNull(absolute);
  if (info === null) return 'file does not exist';
  if (info.isSymbolicLink()) return 'symbolic link is not allowed in document media';
  if (!info.isFile()) return 'not a regular file';
  if (
    containmentRoot !== undefined &&
    !(await isInsideRealRoot(containmentRoot, absolute))
  ) {
    return 'resolved path escapes allowed root';
  }
  if (info.size > maxBytes) {
    return `exceeds ${formatByteCeiling(maxBytes)} limit (${formatByteCeiling(info.size)})`;
  }
  const head = await readLeadingBytes(absolute, MEDIA_SNIFF_BYTES);
  if (!mediaBytesMatch(ext, head)) {
    return `contents do not match .${ext} signature`;
  }
  return null;
}

async function collectMarkdownFiles(
  directory: string,
  collected: string[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new DocumentMediaError(
      'document-directory-unreadable',
      `Cannot read documentation directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      await collectMarkdownFiles(fullPath, collected);
    } else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) {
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
  const files: string[] = [];
  for (const docRoot of resolved.roots) {
    const absolute = path.resolve(input.root, docRoot);
    const stat = await lstatOrNull(absolute);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    await collectMarkdownFiles(absolute, files);
  }
  return [...new Set(files)].sort();
}

/** Resolve explicit Markdown file/directory targets or fall back to declared documentation roots. */
async function resolveMarkdownTargets(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<string[]> {
  const root = path.resolve(input.root);
  const files: string[] = [];
  if (input.targets !== undefined && input.targets.length > 0) {
    for (const rawTarget of input.targets) {
      const resolved = path.resolve(root, rawTarget);
      const stat = await lstatOrNull(resolved);
      if (stat === null) {
        throw new DocumentMediaError(
          'document-path-missing',
          `Document path does not exist: ${rawTarget}`,
        );
      }
      if (stat.isSymbolicLink()) {
        throw new DocumentMediaError(
          'document-path-symlink',
          `Symbolic link target is refused: ${rawTarget}`,
        );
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
          await collectMarkdownFiles(resolved, files);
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
  return [...new Set(files)].sort();
}

/** The Markdown files of targets or documentation roots with their text; an empty one has none to read. */
export async function readMarkdownTargets(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<{ absolute: string; file: string; content: string }[]> {
  const root = path.resolve(input.root);
  const documents: { absolute: string; file: string; content: string }[] = [];
  for (const absolute of await resolveMarkdownTargets(input)) {
    const stat = await lstatOrNull(absolute);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
    documents.push({
      absolute,
      file: toPosixRelative(root, absolute),
      content:
        stat.size === 0
          ? ''
          : await readBoundedRegularFile(absolute, MAX_DOCUMENT_FILE_BYTES),
    });
  }
  return documents;
}

/** Find the enclosing repository root by walking upwards for `.passport.json` or `.git`. */
export async function findDocumentRepositoryRoot(
  startPath: string,
): Promise<string | null> {
  const absolute = path.resolve(startPath);
  const info = await lstatOrNull(absolute);
  let current = info?.isDirectory() ? absolute : path.dirname(absolute);
  for (;;) {
    const [passport, git] = await Promise.all([
      lstatOrNull(path.join(current, PASSPORT_FILE)),
      lstatOrNull(path.join(current, '.git')),
    ]);
    if (passport !== null || git !== null) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Format one document media finding as `file:line src — message`. */
export function formatDocumentMediaFinding(finding: DocumentMediaFileFinding): string {
  return `${finding.file}:${finding.line} ${finding.src} — ${finding.message}`;
}

/** Format one local Markdown link finding as `file:line target — message`. */
export function formatDocumentLinkFinding(finding: DocumentLinkFileFinding): string {
  return `${finding.file}:${finding.line} ${finding.target} — ${finding.message}`;
}

/** What is wrong with the file of a reference and the moment in it; `null` for one not on this disk. */
async function mediaProblem(
  root: string,
  ref: Exclude<DocumentMediaRef, { state: 'refused' }>,
  publicMedia: DocumentMediaDiskOptions | undefined,
): Promise<string | null> {
  const { publicRoot, publicPrefix } = publicMedia ?? {};
  const isPublic = ref.state === 'public';
  if (isPublic && !(publicRoot && publicPrefix && ref.url.startsWith(publicPrefix)))
    return null;
  const name = isPublic ? ref.url : ref.path;
  const media = documentMediaOf(name);
  if (media === null) return null;
  const inside = isPublic && publicRoot ? path.resolve(publicRoot) : root;
  const file = path.resolve(inside, name.replace(/^\/+/u, ''));
  const problem =
    (await mediaFileProblem(file, media.ext, media.max, inside)) ??
    (ref.time === undefined ? null : await mediaTimeProblem(file, ref.time));
  return problem === null ? null : `${problem}: ${name}`;
}

/**
 * Inspect the inline media of Markdown files (`![alt](src)`) and their links to a moment of a video or
 * a sound (`[0:05](take.mp4#t=5)`): resolution, containment, file presence, non-symlink status, byte
 * ceiling, leading magic bytes, and that the file lasts as long as the moment says.
 */
export async function inspectDocumentMedia(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
  readonly publicMedia?: DocumentMediaDiskOptions;
}): Promise<DocumentMediaInspectionReport> {
  const root = path.resolve(input.root);
  const files = await resolveMarkdownTargets(input);
  const findings: DocumentMediaFileFinding[] = [];
  const publicMedia = input.publicMedia;

  for (const file of files) {
    const stat = await lstatOrNull(file);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      continue;
    }
    const content = await readBoundedRegularFile(file, MAX_DOCUMENT_FILE_BYTES);
    const docPath = toPosixRelative(root, file);
    const addresses = [
      ...documentMediaMentions(content).map(({ src, line }) => ({
        src,
        line,
        ref: resolveDocumentMedia(docPath, src, publicMedia),
      })),
      ...documentMediaMoments(docPath, content, publicMedia),
    ].sort((left, right) => left.line - right.line);
    for (const { src, line, ref } of addresses) {
      const message =
        ref.state === 'refused'
          ? ref.message
          : await mediaProblem(root, ref, publicMedia);
      if (message !== null) findings.push({ file: docPath, line, src, message });
    }
  }

  return {
    root,
    checkedFiles: files.length,
    findings,
  };
}

/** The links to local files that are not a moment of a video or a sound, which the media check owns. */
function localLinkMentions(markdown: string): DocumentLink[] {
  return documentLinks(markdown).filter(
    ({ target }) =>
      target !== '' &&
      !target.startsWith('#') &&
      !target.startsWith('//') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(target) &&
      !isDocumentMediaMoment(target),
  );
}

/** Inspect local relative Markdown links (`[label](target)`) inside files or documentation roots. */
export async function inspectDocumentLinks(input: {
  readonly root: string;
  readonly targets?: readonly string[];
  readonly documentationRoots?: readonly string[];
}): Promise<DocumentLinksInspectionReport> {
  const root = path.resolve(input.root);
  const files = await resolveMarkdownTargets(input);
  const findings: DocumentLinkFileFinding[] = [];

  for (const file of files) {
    const stat = await lstatOrNull(file);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      continue;
    }
    const content = await readBoundedRegularFile(file, MAX_DOCUMENT_FILE_BYTES);
    const displayPath = toPosixRelative(root, file);
    for (const mention of localLinkMentions(content)) {
      const rawPath = mention.target.split('#')[0]?.split('?')[0] ?? '';
      if (rawPath === '') continue;
      let decoded: string;
      try {
        decoded = decodeURI(rawPath);
      } catch {
        // tolerates: malformed percent-encoding is surfaced as a structured link finding.
        findings.push({
          file: displayPath,
          line: mention.line,
          target: mention.target,
          message: 'malformed percent-encoding in local link',
        });
        continue;
      }
      if (decoded.startsWith('/')) {
        findings.push({
          file: displayPath,
          line: mention.line,
          target: mention.target,
          message: 'absolute path is not allowed; use a relative link',
        });
        continue;
      }
      const resolved = path.resolve(path.dirname(file), decoded);
      const relToRoot = path.relative(root, resolved);
      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
        findings.push({
          file: displayPath,
          line: mention.line,
          target: mention.target,
          message: 'local link escapes repository root',
        });
        continue;
      }
      const targetInfo = await lstatOrNull(resolved);
      if (targetInfo === null) {
        findings.push({
          file: displayPath,
          line: mention.line,
          target: mention.target,
          message: 'broken local link: target does not exist',
        });
      }
    }
  }

  return {
    root,
    checkedFiles: files.length,
    findings,
  };
}

function safeAssetFileName(name: string): string {
  return name
    .normalize('NFC')
    .replace(/\s+/gu, '-')
    .replace(/[^\p{L}\p{N}._-]/gu, '')
    .replace(/^[._-]+/u, '');
}

/**
 * Copy image, video or sound files into `<docs>/assets/<doc-slug>/` after verifying format, size
 * ceiling, and leading magic bytes, refusing to overwrite an existing file with different bytes,
 * and return ready-to-paste Markdown image lines.
 */
export async function attachDocumentMedia(input: {
  readonly doc: string;
  readonly sources: readonly string[];
  readonly root?: string;
  readonly caption?: string;
  readonly compare?: boolean;
}): Promise<AttachDocumentMediaResult> {
  if (!/\.mdx?$/i.test(input.doc)) {
    throw new DocumentMediaError(
      'document-attach-invalid-doc',
      `First argument must be a Markdown document (.md or .mdx): ${input.doc}`,
    );
  }
  if (input.sources.length === 0) {
    throw new DocumentMediaError(
      'document-attach-no-sources',
      'At least one image, video or sound file is required',
    );
  }
  if (input.compare && input.sources.length !== 2) {
    throw new DocumentMediaError(
      'document-attach-compare-count',
      '--compare requires exactly two files: first "before", then "after"',
    );
  }

  const docAbsolute = path.resolve(input.doc);
  const root =
    input.root !== undefined
      ? path.resolve(input.root)
      : await findDocumentRepositoryRoot(docAbsolute);
  if (root === null) {
    throw new DocumentMediaError(
      'document-attach-outside-repo',
      `Document is outside a repository (.git or ${PASSPORT_FILE}): ${input.doc}`,
    );
  }
  const relDoc = path.relative(root, docAbsolute);
  if (relDoc.startsWith('..') || path.isAbsolute(relDoc)) {
    throw new DocumentMediaError(
      'document-attach-outside-repo',
      `Document is outside repository root ${root}: ${input.doc}`,
    );
  }
  const docPath = relDoc.split(path.sep).join('/');
  const dir = documentAssetsDirOf(docPath);
  if (dir === null) {
    throw new DocumentMediaError(
      'document-attach-outside-docs',
      `Document is outside a docs/ or backlog/ root: ${docPath}`,
    );
  }

  const validated: Array<{
    readonly source: string;
    readonly sourceAbsolute: string;
    readonly name: string;
    readonly targetRelative: string;
    readonly targetAbsolute: string;
  }> = [];

  for (const source of input.sources) {
    const sourceAbsolute = path.resolve(source);
    const name = safeAssetFileName(path.basename(source));
    const media = documentMediaOf(name);
    if (media === null) {
      const ext = name.split('.').at(-1)?.toLowerCase() ?? '';
      const message =
        ext === 'svg'
          ? `${source}: SVG is not allowed in document media; use one of ${DOCUMENT_MEDIA_EXTENSIONS.join(', ')}`
          : `${source}: unsupported media type; use one of ${DOCUMENT_MEDIA_EXTENSIONS.join(', ')}`;
      throw new DocumentMediaError('document-attach-unsupported-type', message);
    }
    const problem = await mediaFileProblem(sourceAbsolute, media.ext, media.max);
    if (problem !== null) {
      throw new DocumentMediaError(
        'document-attach-invalid-file',
        `${source}: ${problem}`,
      );
    }
    const targetRelative = `${dir}/${name}`;
    validated.push({
      source,
      sourceAbsolute,
      name,
      targetRelative,
      targetAbsolute: path.join(root, targetRelative),
    });
  }

  await mkdir(path.join(root, dir), { recursive: true });
  const attached: AttachedDocumentMedia[] = [];
  for (const [index, entry] of validated.entries()) {
    const existing = await lstatOrNull(entry.targetAbsolute);
    let reused = false;
    if (existing !== null) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new DocumentMediaError(
          'document-attach-conflict',
          `${entry.targetRelative} exists and is not a regular file`,
        );
      }
      const [existingHash, sourceHash] = await Promise.all([
        fileSha256(entry.targetAbsolute),
        fileSha256(entry.sourceAbsolute),
      ]);
      if (existingHash !== sourceHash) {
        throw new DocumentMediaError(
          'document-attach-conflict',
          `${entry.targetRelative} already exists with different content; choose another file name`,
        );
      }
      reused = true;
    } else {
      await copyFile(entry.sourceAbsolute, entry.targetAbsolute);
    }
    const state = input.compare ? (index === 0 ? ' "before"' : ' "after"') : '';
    const alt = (
      input.caption ?? entry.name.replace(/\.[^.]+$/u, '').replace(/[-_]+/gu, ' ')
    ).replace(/[[\]]/gu, '');
    const relativeLink = encodeURI(documentRelativePath(docPath, entry.targetRelative));
    attached.push({
      file: entry.source,
      path: entry.targetRelative,
      reused,
      markdown: `![${alt}](${relativeLink}${state})`,
    });
  }

  return {
    doc: docPath,
    dir,
    attached,
    markdown: attached.map((item) => item.markdown).join('\n'),
  };
}
