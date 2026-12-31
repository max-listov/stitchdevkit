const NEWLINE = 0x0a;

/** The bytes one read of a log file brought, and what the reader knows about where they lie. */
interface FilePageInput {
  readonly bytes: Buffer;
  /** The read ended at its ceiling and not at the end of the file. */
  readonly full: boolean;
  /** The read may have begun inside a line. */
  readonly inside: boolean;
  /** Which lines a page with too many of them keeps. */
  readonly keep: 'first' | 'last';
  readonly maxLines: number;
  readonly secrets: readonly string[];
  /** The last line is shown without its newline: the writer has ended and will not add one. */
  readonly ended?: boolean;
}

interface FilePage {
  readonly lines: readonly string[];
  /** Where the page begins and ends in the bytes; the next page begins at its end. */
  readonly start: number;
  readonly end: number;
}

const continues = (byte: number | undefined): boolean => ((byte ?? 0) & 0xc0) === 0x80;

/**
 * Where a part of a line longer than a page ends: before a secret the end of the page would cut,
 * because half a secret matches nothing and would be shown as it is.
 */
function endOfPart(bytes: Buffer, secrets: readonly Buffer[], longest: number): number {
  /* A letter has four bytes at most, so with three left out the place before one is always seen. */
  let end = Math.max(1, bytes.length - Math.max(longest - 1, 3));
  while (end > 1 && continues(bytes[end])) end -= 1;
  for (;;) {
    const cuts = secrets
      .map((secret) => bytes.indexOf(secret, Math.max(0, end - secret.length + 1)))
      .filter((at) => at >= 0 && at < end);
    if (cuts.length === 0) return end;
    const before = Math.min(...cuts);
    /* A page as small as the secret itself: the secret is all of it. */
    if (before === 0) return Math.min(longest, bytes.length);
    end = before;
  }
}

/**
 * Cut the bytes of a log file into whole lines and say where the next page begins.
 *
 * Positions are counted in the bytes that were read and never in the lines that are shown: a line
 * without text is left out of the page and still has its byte, and a character may have several. A
 * position counted from the text fell behind the file, and the end of a line came a second time.
 */
export function pageOfFile(input: FilePageInput): FilePage {
  const { bytes } = input;
  const secrets = input.secrets
    .filter(({ length }) => length > 0)
    .map((s) => Buffer.from(s));
  const longest = Math.max(1, ...secrets.map(({ length }) => length));
  const broken = input.inside ? bytes.indexOf(NEWLINE) + 1 : 0;
  const oneLine = broken === 0 || broken === bytes.length;
  let start = broken;
  if (input.inside && oneLine) {
    /* The page is the inside of one line. What may be the end of a secret is not shown. */
    start = Math.min(longest - 1, bytes.length);
    while (start < bytes.length && continues(bytes[start])) start += 1;
  }
  const found: { text: string; start: number; end: number }[] = [];
  let at = start;
  for (;;) {
    const newline = bytes.indexOf(NEWLINE, at);
    if (newline < 0) break;
    const text = bytes.subarray(at, newline).toString('utf8').replace(/\r$/, '');
    if (text.length > 0) {
      if (input.keep === 'first' && found.length === input.maxLines) break;
      found.push({ text, start: at, end: newline + 1 });
    }
    at = newline + 1;
  }
  const part = oneLine && input.full && at === start && at < bytes.length;
  const last = input.ended === true && !input.full && found.length < input.maxLines;
  if (part || (last && at < bytes.length)) {
    const end = part
      ? at + endOfPart(bytes.subarray(at), secrets, longest)
      : bytes.length;
    found.push({ text: bytes.subarray(at, end).toString('utf8'), start: at, end });
    at = end;
  }
  const kept = input.keep === 'last' ? found.slice(-input.maxLines) : found;
  return {
    lines: kept.map(({ text }) => text),
    start: input.keep === 'last' ? (kept[0]?.start ?? start) : start,
    end: at,
  };
}
