import {
  type DocumentVocabulary,
  labelPattern,
} from '../quality/src/document-vocabulary.ts';
import { parseStrictUtcInstant } from './calendar-date.ts';
import { proseMask } from './markdown-fence.ts';

/**
 * Reading the body of a journal: slices, releases and the final record.
 *
 * Headings inside code fences are samples, not structure, so every reader works
 * over the prose lines only. The words of the headings (a slice, an audit, the
 * releases of the epoch, its final record) come from the vocabulary the repository
 * declares; the grammar around them is the same in every language. No pattern uses a
 * word boundary next to a label, because a regex word boundary is defined over ASCII
 * word characters and never fires beside a letter of another script; whitespace
 * lookaheads take its place.
 */

const LEVEL_TWO_HEADING = /^##\s/;
const RELEASE_ROW = /^\|\s*`([0-9a-f]{7,40})`\s*\|\s*(.*?)\s*\|/;
const RELEASE_INSTANT = /^`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)`$/;
const DASH_ONLY = /^—$/;

/** The heading patterns of one vocabulary, built once for it. */
interface JournalHeadings {
  readonly slice: RegExp;
  /** Any heading that numbers a slice or an audit, readable or not; a heading that merely starts with the word names no slice. */
  readonly sliceClaim: RegExp;
  readonly finalRecord: RegExp;
  readonly releases: RegExp;
}

const HEADINGS = new WeakMap<DocumentVocabulary, JournalHeadings>();

function headingsOf(vocabulary: DocumentVocabulary): JournalHeadings {
  const known = HEADINGS.get(vocabulary);
  if (known !== undefined) return known;
  const slice = labelPattern(vocabulary, ['slice']);
  const claims = labelPattern(vocabulary, ['slice', 'audit']);
  const built: JournalHeadings = {
    slice: new RegExp(
      `^#{2,3}\\s+(?:${slice})\\s+(\\d+)\\s+—\\s+(.+?),\\s+\`(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2})?Z)\`$`,
      'u',
    ),
    sliceClaim: new RegExp(`^#{2,3}\\s+(?:${claims})\\s+(?:№\\s*)?\\d`, 'u'),
    finalRecord: new RegExp(
      `^##\\s+(?:${labelPattern(vocabulary, ['epochSummary'])})(?=\\s|$)`,
      'u',
    ),
    releases: new RegExp(
      `^##\\s+(?:${labelPattern(vocabulary, ['epochReleases'])})(?=\\s|$)`,
      'u',
    ),
  };
  HEADINGS.set(vocabulary, built);
  return built;
}

export interface EpochSlice {
  n: number;
  name: string;
  /** The instant exactly as written, always UTC. */
  at: string;
  /** Line of the heading. */
  line: number;
  /** The lines of the slice, outside code fences, up to the next slice or `##` heading. */
  body: { line: number; text: string }[];
}

export interface EpochRelease {
  sha: string;
  /** Null when the release is listed but was never activated. */
  activatedAt: string | null;
}

export interface BodyLine {
  line: number;
  text: string;
}

/** The body lines outside code fences, NFC-normalized: a heading inside a fence is a sample, not structure. */
export function proseLines(lines: readonly string[], from: number): BodyLine[] {
  const body = lines.slice(from);
  const mask = proseMask(body);
  const prose: BodyLine[] = [];
  body.forEach((text, offset) => {
    if (mask[offset])
      prose.push({ line: from + offset + 1, text: text.normalize('NFC') });
  });
  return prose;
}

/** Slices as written, plus the claims that could not be read as one. */
export function readSlices(
  prose: readonly BodyLine[],
  vocabulary: DocumentVocabulary,
): {
  slices: EpochSlice[];
  unreadable: BodyLine[];
} {
  const headings = headingsOf(vocabulary);
  const slices: EpochSlice[] = [];
  const unreadable: BodyLine[] = [];
  let open: EpochSlice | null = null;
  for (const entry of prose) {
    const heading = headings.slice.exec(entry.text);
    const [, number, name, at] = heading ?? [];
    if (number !== undefined && name !== undefined && at !== undefined) {
      if (parseStrictUtcInstant(at) === undefined) {
        unreadable.push(entry);
        open = null;
        continue;
      }
      open = { n: Number(number), name, at, line: entry.line, body: [] };
      slices.push(open);
      continue;
    }
    if (headings.sliceClaim.test(entry.text)) {
      unreadable.push(entry);
      open = null;
      continue;
    }
    if (LEVEL_TWO_HEADING.test(entry.text)) open = null;
    open?.body.push(entry);
  }
  return { slices, unreadable };
}

export function readReleases(
  prose: readonly BodyLine[],
  vocabulary: DocumentVocabulary,
): {
  releases: EpochRelease[];
  unreadable: BodyLine[];
} {
  const headings = headingsOf(vocabulary);
  const releases: EpochRelease[] = [];
  const unreadable: BodyLine[] = [];
  let inTable = false;
  for (const entry of prose) {
    if (headings.releases.test(entry.text)) {
      inTable = true;
      continue;
    }
    if (LEVEL_TWO_HEADING.test(entry.text)) inTable = false;
    const row = inTable ? RELEASE_ROW.exec(entry.text) : null;
    const [, sha, cell] = row ?? [];
    if (sha === undefined || cell === undefined) continue;
    const instant = RELEASE_INSTANT.exec(cell)?.[1];
    if (instant !== undefined && parseStrictUtcInstant(instant) !== undefined) {
      releases.push({ sha, activatedAt: instant });
    } else if (DASH_ONLY.test(cell)) {
      releases.push({ sha, activatedAt: null });
    } else {
      unreadable.push(entry);
    }
  }
  return { releases, unreadable };
}

/** Whether the journal ends its epoch with a final record section. */
export function hasFinalRecord(
  prose: readonly BodyLine[],
  vocabulary: DocumentVocabulary,
): boolean {
  const { finalRecord } = headingsOf(vocabulary);
  return prose.some((entry) => finalRecord.test(entry.text));
}
