import { splitFrontmatter } from '../../../src/frontmatter.ts';
import { proseMask } from '../../../src/markdown-fence.ts';
import {
  type DocumentMediaRef,
  documentMediaOf,
  type ResolveDocumentMediaOptions,
  resolveDocumentMedia,
} from './contract.ts';
import { documentMediaTime } from './time.ts';

/** One inline Markdown image, video or sound mention extracted from document text. */
export interface DocumentMediaMention {
  readonly src: string;
  readonly alt: string;
  readonly title: string;
  readonly line: number;
}

/** One ordinary Markdown link, with its words as they are written. */
export interface DocumentLink {
  readonly text: string;
  readonly target: string;
  readonly line: number;
}

/** A link to a moment of a video or a sound: `[0:05, the row blinks](assets/x/take.mp4#t=5)`. */
export interface DocumentMediaMoment {
  readonly text: string;
  readonly src: string;
  readonly line: number;
  /** The file and its `time`, or why the link leads nowhere. */
  readonly ref: DocumentMediaRef;
}

const ADDRESS = String.raw`\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+(?:"([^"\n]*)"|'([^'\n]*)'))?\s*\)`;
const IMAGE_PATTERN = new RegExp(String.raw`!\[([^\]\n]*)\]${ADDRESS}`, 'g');
/** The words of a link may hold one pair of brackets, which is what a picture in a link is. */
const LINK_PATTERN = new RegExp(
  String.raw`(?<!!)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]${ADDRESS}`,
  'g',
);

interface ProseLine {
  /** The line with its inline code blanked, each character keeping its place. */
  readonly text: string;
  readonly written: string;
  readonly line: number;
}

/** The lines outside the YAML header and fenced code, with 1-based numbers. */
function proseLines(markdown: string): ProseLine[] {
  const normalized = markdown.replaceAll('\r\n', '\n');
  const frontmatter = splitFrontmatter(normalized);
  const start = frontmatter.status === 'present' ? frontmatter.end + 1 : 0;
  const lines = normalized.split('\n').slice(start);
  const prose = proseMask(lines);
  return lines.flatMap((written, index) =>
    prose[index]
      ? [
          {
            text: written.replace(/`+[^`]*`+/g, (code) => ' '.repeat(code.length)),
            written,
            line: start + index + 1,
          },
        ]
      : [],
  );
}

const addressOf = (written: string | undefined): string =>
  (written ?? '').replace(/^<(.*)>$/, '$1').trim();

/**
 * Extract Markdown image, video and sound mentions (`![alt](src "title")`) in document order with
 * 1-based line numbers. Skips YAML frontmatter, fenced code blocks (respecting fence length), and
 * inline code spans so documentation examples are not treated as live media references.
 */
export function documentMediaMentions(markdown: string): DocumentMediaMention[] {
  return proseLines(markdown).flatMap(({ text, line }) =>
    [...text.matchAll(IMAGE_PATTERN)].map((match) => ({
      alt: match[1] ?? '',
      src: addressOf(match[2]),
      title: match[3] ?? match[4] ?? '',
      line,
    })),
  );
}

/** The ordinary links of a document, by the same rules of what is prose. */
export function documentLinks(markdown: string): DocumentLink[] {
  return proseLines(markdown).flatMap(({ text, written, line }) =>
    [...text.matchAll(LINK_PATTERN)].map((match) => {
      const words = match.index + 1;
      return {
        text: written.slice(words, words + (match[1] ?? '').length),
        target: addressOf(match[2]),
        line,
      };
    }),
  );
}

/** The document with every link to an address of `scheme` replaced by its words; all else stays byte for byte. */
export function withoutLinksTo(markdown: string, scheme: string): string {
  const lines = markdown.split('\n');
  for (const { text, written, line } of proseLines(markdown)) {
    let words = '';
    let from = 0;
    for (const match of text.matchAll(LINK_PATTERN)) {
      if (!addressOf(match[2]).startsWith(scheme)) continue;
      const start = match.index + 1;
      words +=
        written.slice(from, match.index) +
        written.slice(start, start + (match[1] ?? '').length);
      from = match.index + match[0].length;
    }
    if (from === 0) continue;
    const end = lines[line - 1]?.endsWith('\r') ? '\r' : '';
    lines[line - 1] = words + written.slice(from) + end;
  }
  return lines.join('\n');
}

/** Whether an address names a moment: a video or a sound, and a time in it, readable or not. */
export function isDocumentMediaMoment(address: string): boolean {
  const kind = documentMediaOf(address.split(/[?#]/)[0] ?? '')?.kind;
  return (
    (kind === 'video' || kind === 'audio') &&
    documentMediaTime(address).state !== 'absent'
  );
}

/**
 * The links of a document that lead to a moment of a video or a sound, apart from its images. A link
 * to a file without a time is an ordinary link and is not here.
 */
export function documentMediaMoments(
  docPath: string,
  markdown: string,
  options: ResolveDocumentMediaOptions = {},
): DocumentMediaMoment[] {
  return documentLinks(markdown)
    .filter(({ target }) => isDocumentMediaMoment(target))
    .map(({ text, target, line }) => ({
      text,
      src: target,
      line,
      ref: resolveDocumentMedia(docPath, target, options),
    }));
}
