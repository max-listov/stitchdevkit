import { inflateRawSync } from 'node:zlib';
import type { RequirementBlock } from './requirements-trace-contract.ts';
import { SQUEEZED, squeezeQuoted } from './requirements-trace-specs.ts';

/**
 * A DOCX read into numbered blocks, with the pages Word last rendered.
 *
 * `lastRenderedPageBreak` is the only page fact the file holds: a layout engine other than Word
 * paginates differently, and the customer opens the file in Word. A break before the first
 * character of a block puts the block on the next page; a break inside one is kept as an offset,
 * so a quote from the far side of it gets its own page.
 */

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/** One member of a ZIP archive, `null` when it has none; read from the central directory. */
export function readZipEntry(archive: Uint8Array, name: string): Uint8Array | null {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let end = archive.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== END_OF_DIRECTORY) end -= 1;
  if (end < 0) throw new Error('docx-not-a-zip-archive');
  const entries = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let index = 0; index < entries; index += 1) {
    if (view.getUint32(at, true) !== DIRECTORY_ENTRY)
      throw new Error('docx-central-directory-damaged');
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entry = new TextDecoder().decode(
      archive.subarray(at + 46, at + 46 + nameLength),
    );
    if (entry === name) {
      if (view.getUint32(local, true) !== LOCAL_ENTRY)
        throw new Error('docx-local-entry-damaged');
      const data =
        local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const bytes = archive.subarray(data, data + compressed);
      if (method === STORED) return bytes;
      if (method === DEFLATED) return inflateRawSync(bytes);
      throw new Error(`docx-compression-unsupported: ${method}`);
    }
    at += 46 + nameLength + extra + comment;
  }
  return null;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeText(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(\w+));/g, (whole, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ENTITIES[name] ?? whole;
  });
}

/** Subtrees whose text is not the document's: an old version, or a copy of what precedes it. */
const SKIPPED = new Set([
  'mc:Fallback',
  'w:del',
  'w:moveFrom',
  'w:pPrChange',
  'w:rPrChange',
]);

const TAG = /<(\/?)([\w:]+)((?:\s[^<>]*?)?)(\/?)>|([^<]+)/g;

const attributeOf = (attributes: string, name: string): string | undefined =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1];

/** The styles of `word/styles.xml` that are headings: a style id does not say so in a localized Word. */
export function headingStylesOf(xml: string): Set<string> {
  const styles = new Set<string>();
  for (const [style] of xml.matchAll(/<w:style [\s\S]*?<\/w:style>/g)) {
    const id = /w:styleId="([^"]*)"/.exec(style)?.[1];
    if (
      id !== undefined &&
      (/<w:name w:val="heading \d+"/i.test(style) || /<w:outlineLvl /.test(style))
    )
      styles.add(id);
  }
  return styles;
}

interface Paragraph {
  text: string;
  style: string;
  outline: boolean;
  /** Offsets into `text` of the page breaks it holds. */
  breaks: number[];
}

interface Cell {
  text: string;
  breaks: number[];
}

interface Row {
  cells: Cell[];
  page: number;
}

export interface LocatedBlock extends RequirementBlock {
  page: number;
  /** Offsets into `text` after which the following page begins. */
  breaks: number[];
  /** Cells of a table row begin on one page, so a break of one says nothing of the next. */
  cells?: LocatedCell[];
}

interface LocatedCell {
  start: number;
  end: number;
  page: number;
  breaks: number[];
}

/** One walk over the document: nesting is a stack, the page counter belongs to the walk. */
class DocumentWalk {
  readonly blocks: LocatedBlock[] = [];
  page = 1;
  /** A hard break waiting for its text: Word also writes the rendered break it caused. */
  hardBreakPending = false;
  private section = 'intro';
  /** Once a heading has a number, a heading without one belongs to the numbered section. */
  private numbered = false;
  /** Nested tables flatten into the cell of the outer row. */
  private readonly rows: Row[] = [];
  private tableDepth = 0;

  constructor(
    private readonly idPrefix: string,
    private readonly headings: ReadonlySet<string>,
  ) {}

  private push(
    kind: RequirementBlock['kind'],
    text: string,
    first: number,
    breaks: number[],
  ) {
    const id = `${this.idPrefix}-${String(this.blocks.length + 1).padStart(3, '0')}`;
    this.blocks.push({ id, section: this.section, kind, text, page: first, breaks });
  }

  openRow(): void {
    this.tableDepth += 1;
    if (this.tableDepth === 1) this.rows.push({ cells: [], page: this.page });
  }

  openCell(): void {
    const row = this.rows.at(-1);
    if (row === undefined || this.tableDepth !== 1) return;
    row.cells.push({ text: '', breaks: [] });
    this.page = row.page;
  }

  /** The page after a row is the one its longest cell reached; every cell starts where it does. */
  closeRow(): void {
    this.tableDepth -= 1;
    if (this.tableDepth !== 0) return;
    const row = this.rows.pop();
    if (row === undefined) return;
    const longest = row.cells.reduce<Cell | null>(
      (best, cell) =>
        best === null || cell.breaks.length > best.breaks.length ? cell : best,
      null,
    );
    const breaks = longest?.breaks ?? [];
    this.page = row.page + breaks.length;
    const filled = row.cells.filter((cell) => cell.text !== '');
    if (filled.length === 0) return;
    let offset = 0;
    let shifted: number[] = [];
    const cells: LocatedCell[] = [];
    for (const cell of filled) {
      const located = cell.breaks.map((at) => at + offset);
      if (cell === longest) shifted = located;
      cells.push({
        start: offset,
        end: offset + cell.text.length,
        page: row.page,
        breaks: located,
      });
      offset += cell.text.length + 3;
    }
    const lead = shifted.filter((at) => at === 0).length;
    this.push(
      'table-row',
      filled.map((cell) => cell.text).join(' | '),
      row.page + lead,
      shifted.slice(lead),
    );
    const block = this.blocks.at(-1);
    if (block !== undefined) block.cells = cells;
  }

  closeParagraph(paragraph: Paragraph): void {
    const lead = paragraph.text.length - paragraph.text.trimStart().length;
    const text = paragraph.text.trim();
    const offsets = paragraph.breaks.map((at) => Math.max(0, at - lead));
    const inside = offsets.filter((at) => at > 0 && at < text.length);
    const before = offsets.filter((at) => at === 0).length;
    const cell = this.rows.at(-1)?.cells.at(-1);
    if (cell !== undefined) {
      const start = cell.text === '' ? 0 : cell.text.length + (text === '' ? 0 : 1);
      if (text !== '') cell.text = cell.text === '' ? text : `${cell.text} ${text}`;
      cell.breaks.push(...offsets.map((at) => start + at));
      this.page += paragraph.breaks.length;
      return;
    }
    const first = this.page + before;
    this.page += paragraph.breaks.length;
    if (text === '') return;
    const heading =
      paragraph.outline ||
      /^heading/i.test(paragraph.style) ||
      this.headings.has(paragraph.style);
    if (heading) {
      const number = /^\d+(?:\.\d+)+|^\d+(?=[.)])/.exec(text)?.[0];
      if (number !== undefined) this.numbered = true;
      if (number !== undefined || !this.numbered) this.section = number ?? text;
    }
    this.push(heading ? 'heading' : 'paragraph', text, first, inside);
  }
}

/** Paragraphs and table rows of `word/document.xml`, in document order, with their pages. */
export function blocksOfDocumentXml(
  xml: string,
  idPrefix: string,
  headings: ReadonlySet<string> = new Set(),
): LocatedBlock[] {
  const walk = new DocumentWalk(idPrefix, headings);
  const paragraphs: Paragraph[] = [];
  let skipped = 0;
  let inText = false;
  const addBreak = (hard: boolean) => {
    const paragraph = paragraphs.at(-1);
    if (paragraph === undefined) return;
    if (!hard && walk.hardBreakPending) return;
    paragraph.breaks.push(paragraph.text.length);
    if (!hard) return;
    /* Like a line break it parts the words around it, and `addText` would end the pending state. */
    paragraph.text += ' ';
    walk.hardBreakPending = true;
  };
  const addText = (text: string) => {
    const paragraph = paragraphs.at(-1);
    if (paragraph === undefined || text === '') return;
    paragraph.text += text;
    walk.hardBreakPending = false;
  };
  for (const match of xml.matchAll(TAG)) {
    const [, closing, name = '', attributes = '', empty, text] = match;
    if (text !== undefined) {
      if (inText && skipped === 0) addText(decodeText(text));
      continue;
    }
    if (SKIPPED.has(name)) {
      if (!empty) skipped += closing ? -1 : 1;
      continue;
    }
    if (skipped > 0) continue;
    if (closing) {
      if (name === 'w:t') inText = false;
      else if (name === 'w:tr') walk.closeRow();
      else if (name === 'w:p') {
        const paragraph = paragraphs.pop();
        if (paragraph !== undefined) walk.closeParagraph(paragraph);
      }
      continue;
    }
    if (name === 'w:p' && !empty)
      paragraphs.push({ text: '', style: '', outline: false, breaks: [] });
    else if (name === 'w:tr' && !empty) walk.openRow();
    else if (name === 'w:tc' && !empty) walk.openCell();
    else if (name === 'w:t' && !empty) inText = true;
    else if (name === 'w:lastRenderedPageBreak') addBreak(false);
    else if (name === 'w:br') {
      if (attributeOf(attributes, 'w:type') === 'page') addBreak(true);
      else addText(' ');
    } else if (name === 'w:cr') addText(' ');
    else if (name === 'w:tab' && attributeOf(attributes, 'w:val') === undefined)
      addText('\t');
    else if (name === 'w:noBreakHyphen') addText('-');
    else if (name === 'w:pStyle') {
      const paragraph = paragraphs.at(-1);
      if (paragraph !== undefined)
        paragraph.style = attributeOf(attributes, 'w:val') ?? '';
    } else if (name === 'w:outlineLvl') {
      const paragraph = paragraphs.at(-1);
      if (paragraph !== undefined) paragraph.outline = true;
    }
  }
  return walk.blocks;
}

/** The blocks of a DOCX file, read from its bytes. */
export function blocksOfDocx(bytes: Uint8Array, idPrefix: string): LocatedBlock[] {
  const document = readZipEntry(bytes, 'word/document.xml');
  if (document === null) throw new Error('docx-entry-missing: word/document.xml');
  const styles = readZipEntry(bytes, 'word/styles.xml');
  return blocksOfDocumentXml(
    new TextDecoder().decode(document),
    idPrefix,
    headingStylesOf(styles === null ? '' : new TextDecoder().decode(styles)),
  );
}

/** The page a quote of a located block stands on; `null` when the block does not hold it. */
export function pageOfQuote(block: LocatedBlock, quote: string): number | null {
  return pagesOfQuote(block, quote)[0] ?? null;
}

/** The page of each place the block repeats a quote, first place first. */
export function pagesOfQuote(block: LocatedBlock, quote: string): number[] {
  return squeezedOffsetsOf(block.text, quote).map((at) => {
    const cell = block.cells?.find(({ start, end }) => at >= start && at < end);
    return cell === undefined
      ? block.page + block.breaks.filter((offset) => offset <= at).length
      : cell.page + cell.breaks.filter((offset) => offset <= at).length;
  });
}

/** The quotes that stand past the first page of their block, as `quotePages` holds them. */
export function quotePagesOf(
  blocks: readonly LocatedBlock[],
  quotes: readonly { id: string; quote: string }[],
): Record<string, Record<string, number>> {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const pages: Record<string, Record<string, number>> = {};
  for (const { id, quote } of quotes) {
    const block = byId.get(id);
    const page = block === undefined ? null : pageOfQuote(block, quote);
    if (page === null || page === block?.page) continue;
    pages[id] = { ...pages[id], [quote]: page };
  }
  return pages;
}

/** Where `quote` begins in `text`, compared the way a trace entry is compared with its block. */
function squeezedOffsetsOf(text: string, quote: string): number[] {
  let squeezed = '';
  const origins: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (!SQUEEZED.test(character)) {
      squeezed += character;
      origins.push(index);
    } else if (squeezed !== '' && !squeezed.endsWith(' ')) {
      squeezed += ' ';
      origins.push(index);
    }
  }
  const needle = squeezeQuoted(quote);
  const offsets: number[] = [];
  if (needle === '') return offsets;
  for (
    let at = squeezed.indexOf(needle);
    at !== -1;
    at = squeezed.indexOf(needle, at + 1)
  )
    offsets.push(origins[at] ?? at);
  return offsets;
}
