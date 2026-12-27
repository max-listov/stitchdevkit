import { z } from 'zod';
import { splitFrontmatter } from '../../../src/frontmatter.ts';
import { EVIDENCE_MEDIA } from '../evidence/schema.ts';

/**
 * Browser-safe contract for inline images and videos in Markdown documents.
 *
 * Canonical illustration assets live under `<docs>/assets/<doc-slug>/` and are referenced with
 * ordinary relative Markdown image syntax (`![caption](../../assets/<doc-slug>/shot.png)`).
 * Allowed formats and byte ceilings derive directly from `EVIDENCE_MEDIA` (raster images and
 * compressed video only; SVG, HTML, and text formats are refused).
 */

/** Canonical directory name under `<docs>/` holding document illustration assets. */
export const DOCUMENT_ASSETS_DIR = 'assets';

/** Supported displayable media categories in Markdown documents. */
export type DocumentMediaKind = 'image' | 'video';

/** Allowed inline document media extensions, derived from the shared evidence contract (no SVG or text). */
export const DOCUMENT_MEDIA_EXTENSIONS = [
  'png',
  'jpg',
  'jpeg',
  'webp',
  'avif',
  'gif',
  'mp4',
  'webm',
] as const;

/** Lowercase file extension accepted for inline document media. */
export type DocumentMediaExtension = (typeof DOCUMENT_MEDIA_EXTENSIONS)[number];

/** Extension, display kind, MIME content type, and byte ceiling for one inline document media format. */
export interface DocumentMediaDescriptor {
  readonly ext: DocumentMediaExtension;
  readonly kind: DocumentMediaKind;
  readonly type: string;
  readonly max: number;
}

function extensionOf(file: string): string {
  const name = file.split('/').at(-1) ?? '';
  return name.includes('.') ? (name.split('.').at(-1)?.toLowerCase() ?? '') : '';
}

const DOCUMENT_MEDIA_BY_EXT: ReadonlyMap<string, DocumentMediaDescriptor> = new Map(
  DOCUMENT_MEDIA_EXTENSIONS.map((ext) => {
    const media = EVIDENCE_MEDIA[ext];
    return [ext, { ext, kind: media.media, type: media.type, max: media.max }];
  }),
);

/** Media descriptor for a file path with an allowed inline media extension, or `null`. */
export function documentMediaOf(file: string): DocumentMediaDescriptor | null {
  const ext = extensionOf(file);
  return DOCUMENT_MEDIA_BY_EXT.get(ext) ?? null;
}

/**
 * Repository-relative documentation root containing `docPath`: the nearest ancestor directory
 * named `docs`, or the parent directory above `backlog/` when a repository keeps `backlog/`
 * without a `docs/` wrapper. Returns `null` when the document sits outside both layouts.
 */
export function documentDocsRoot(docPath: string): string | null {
  const parts = docPath.split('/').filter((part) => part !== '' && part !== '.');
  parts.pop();
  const docs = parts.lastIndexOf('docs');
  if (docs !== -1) return parts.slice(0, docs + 1).join('/');
  const backlog = parts.indexOf('backlog');
  return backlog === -1 ? null : parts.slice(0, backlog).join('/');
}

/**
 * Repository-relative directories from which `docPath` may read local media.
 * Documents under `<docs>` stay inside `<docs>`; top-level documents (such as `README.md`)
 * may read only from sibling `docs/` or `assets/` directories.
 */
export function documentMediaRoots(docPath: string): string[] {
  const docs = documentDocsRoot(docPath);
  if (docs !== null) return [docs];
  const folder = docPath.split('/').filter((part) => part !== '' && part !== '.');
  folder.pop();
  return ['docs', DOCUMENT_ASSETS_DIR].map((name) => [...folder, name].join('/'));
}

/** Document file basename without its `.md` / `.mdx` extension. */
export function documentSlugOf(docPath: string): string {
  return (docPath.split('/').at(-1) ?? '').replace(/\.mdx?$/i, '');
}

/** Canonical `<docs>/assets/<doc-slug>` directory for `docPath`, or `null` outside `<docs>`. */
export function documentAssetsDirOf(docPath: string): string | null {
  const root = documentDocsRoot(docPath);
  const slug = documentSlugOf(docPath);
  if (root === null || slug === '') return null;
  return [root, DOCUMENT_ASSETS_DIR, slug].filter(Boolean).join('/');
}

/** Compute the POSIX relative path written in Markdown from `docPath` to `filePath`. */
export function documentRelativePath(docPath: string, filePath: string): string {
  const from = docPath.split('/').slice(0, -1);
  const to = filePath.split('/');
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) {
    common += 1;
  }
  return [...from.slice(common).map(() => '..'), ...to.slice(common)].join('/');
}

/** Machine-readable reason why a document media reference was refused. */
export type DocumentMediaRefusal =
  'empty' | 'scheme' | 'absolute' | 'outside' | 'type' | 'name';

/** Resolution verdict for one Markdown image/video `src` inside a document. */
export type DocumentMediaRef =
  | {
      readonly state: 'repository';
      readonly path: string;
      readonly kind: DocumentMediaKind;
    }
  | { readonly state: 'public'; readonly url: string; readonly kind: DocumentMediaKind }
  | {
      readonly state: 'refused';
      readonly reason: DocumentMediaRefusal;
      readonly message: string;
    };

/** Optional viewer-provided static asset prefix (for example `/img/`) and origins mapped to it. */
export interface ResolveDocumentMediaOptions {
  readonly publicPrefix?: string;
  readonly publicOrigins?: readonly string[];
}

function refused(reason: DocumentMediaRefusal, message: string): DocumentMediaRef {
  return { state: 'refused', reason, message };
}

const SEGMENT_NAME_PATTERN = /^[\p{L}\p{N}_][\p{L}\p{N}._ ()+,=@-]*$/u;
const ALLOWED_TYPES_LIST = DOCUMENT_MEDIA_EXTENSIONS.join(', ');

function unsupportedTypeRefusal(targetPath: string): DocumentMediaRef {
  const ext = extensionOf(targetPath);
  if (ext === 'svg') {
    return refused(
      'type',
      `SVG is not allowed in document media; use one of ${ALLOWED_TYPES_LIST}`,
    );
  }
  return refused(
    'type',
    `Unsupported document media type; use one of ${ALLOWED_TYPES_LIST}`,
  );
}

function stripPublicOrigin(
  written: string,
  options: ResolveDocumentMediaOptions,
): string {
  const prefix = options.publicPrefix;
  if (!prefix || !options.publicOrigins?.length) return written;
  for (const origin of options.publicOrigins) {
    const normalizedOrigin = origin.replace(/\/+$/u, '');
    if (written.startsWith(`${normalizedOrigin}${prefix}`)) {
      return written.slice(normalizedOrigin.length);
    }
  }
  return written;
}

/**
 * Resolve one Markdown media `src` written inside `docPath` (a repository-relative path).
 *
 * Refuses path traversal outside the document's allowed `<docs>` root, hidden segments,
 * non-HTTPS URL schemes, arbitrary absolute paths, SVG files/data URLs, and unsupported formats.
 */
export function resolveDocumentMedia(
  docPath: string,
  src: string,
  options: ResolveDocumentMediaOptions = {},
): DocumentMediaRef {
  const written = src.trim().replace(/^<(.*)>$/, '$1');
  const raw = stripPublicOrigin(written, options);
  if (raw === '') return refused('empty', 'Empty media address');
  if (/^https:\/\//i.test(raw)) {
    const kind = documentMediaOf(raw.split(/[?#]/)[0] ?? '')?.kind ?? 'image';
    return { state: 'public', url: raw, kind };
  }
  if (/^data:image\/svg\+xml\b/i.test(raw)) {
    return refused(
      'type',
      'SVG data URLs are not allowed in document media; use raster png, jpeg, webp, gif, or avif',
    );
  }
  if (/^data:image\/(png|jpeg|webp|gif|avif);/i.test(raw)) {
    return { state: 'public', url: raw, kind: 'image' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) {
    return refused(
      'scheme',
      `Address ${raw.slice(0, 40)} is not allowed: only https and repository files are accepted`,
    );
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURI(raw.split(/[?#]/)[0] ?? '');
  } catch {
    // tolerates: malformed percent-encoding is surfaced as a structured name refusal.
    return refused('name', 'Media address has malformed percent-encoding');
  }
  if (decodedPath.includes('\\') || decodedPath.includes('\0')) {
    return refused('name', 'Backslash or NUL byte is not allowed in a media path');
  }
  if (decodedPath.startsWith('/')) {
    const prefix = options.publicPrefix;
    if (
      prefix &&
      decodedPath.startsWith(prefix) &&
      !decodedPath.split('/').includes('..')
    ) {
      const media = documentMediaOf(decodedPath);
      if (!media) return unsupportedTypeRefusal(decodedPath);
      return { state: 'public', url: decodedPath, kind: media.kind };
    }
    return refused(
      'absolute',
      'Absolute path is not allowed; write a path relative to the document',
    );
  }

  const roots = documentMediaRoots(docPath);
  const parts = docPath.split('/').slice(0, -1);
  for (const segment of decodedPath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) {
        return refused('outside', 'Media path escapes the repository root');
      }
      parts.pop();
      continue;
    }
    if (!SEGMENT_NAME_PATTERN.test(segment)) {
      return refused(
        'name',
        `Disallowed path segment in media path: ${segment.slice(0, 60)}`,
      );
    }
    parts.push(segment);
  }

  const resolved = parts.join('/');
  if (!roots.some((root) => root === '' || resolved.startsWith(`${root}/`))) {
    return refused(
      'outside',
      `Media file is outside documentation root ${roots.map((root) => `${root}/`).join(' or ')}`,
    );
  }
  const media = documentMediaOf(resolved);
  if (!media) return unsupportedTypeRefusal(resolved);
  return { state: 'repository', path: resolved, kind: media.kind };
}

/** Comparison role recognized from an inline Markdown image title. */
export type DocumentMediaState = 'before' | 'after';

const BEFORE_TITLES = new Set(['before', '\u0434\u043e']);
const AFTER_TITLES = new Set(['after', '\u043f\u043e\u0441\u043b\u0435']);

/**
 * Parse an inline image comparison title (`"before"` / `"after"` and localized equivalents),
 * or return `null` when the title does not declare a comparison side.
 */
export function documentMediaState(title: string | undefined): DocumentMediaState | null {
  const word = (title ?? '').trim().toLowerCase();
  if (BEFORE_TITLES.has(word)) return 'before';
  if (AFTER_TITLES.has(word)) return 'after';
  return null;
}

/** One inline Markdown image/video mention extracted from document text. */
export interface DocumentMediaMention {
  readonly src: string;
  readonly alt: string;
  readonly title: string;
  readonly line: number;
}

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const IMAGE_PATTERN =
  /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+(?:"([^"\n]*)"|'([^'\n]*)'))?\s*\)/g;

/**
 * Extract Markdown image/video mentions (`![alt](src "title")`) in document order with 1-based
 * line numbers. Skips YAML frontmatter, fenced code blocks (respecting fence length), and
 * inline code spans so documentation examples are not treated as live media references.
 */
export function documentMediaMentions(markdown: string): DocumentMediaMention[] {
  const normalized = markdown.replaceAll('\r\n', '\n');
  const lines = normalized.split('\n');
  const found: DocumentMediaMention[] = [];
  const frontmatter = splitFrontmatter(normalized);
  const start = frontmatter.status === 'present' ? frontmatter.end + 1 : 0;
  let activeFence: { readonly char: string; readonly length: number } | null = null;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (activeFence === null) {
      const open = FENCE_OPEN.exec(line);
      if (open) {
        const marker = open[1] ?? '';
        const info = open[2] ?? '';
        if (!(marker.startsWith('`') && info.includes('`'))) {
          activeFence = { char: marker[0] ?? '`', length: marker.length };
          continue;
        }
      }
    } else {
      const closePattern = new RegExp(
        `^\\s{0,3}${activeFence.char}{${activeFence.length},}[ \\t]*$`,
      );
      if (closePattern.test(line)) {
        activeFence = null;
      }
      continue;
    }
    const text = line.replace(/`+[^`]*`+/g, (code) => ' '.repeat(code.length));
    for (const match of text.matchAll(IMAGE_PATTERN)) {
      found.push({
        alt: match[1] ?? '',
        src: (match[2] ?? '').replace(/^<(.*)>$/, '$1'),
        title: match[3] ?? match[4] ?? '',
        line: index + 1,
      });
    }
  }
  return found;
}

/** Request query contract for reading a document media file from a repository checkout. */
export const DocumentMediaQuerySchema = z.strictObject({
  repoKey: z.string().min(1).max(512),
  workspace: z.string().max(4096).default(''),
  doc: z
    .string()
    .min(1)
    .max(512)
    .regex(/\.mdx?$/i, { message: 'doc must be a repository-relative Markdown path' }),
  src: z.string().min(1).max(1024),
});
export type DocumentMediaQuery = z.output<typeof DocumentMediaQuerySchema>;
