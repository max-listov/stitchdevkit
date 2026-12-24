import { type Document, LineCounter, parseDocument } from 'yaml';

/** A task header parsed once, for every reader of one of its fields. Positions are one-based within it. */
export interface TaskHeader {
  readonly text: string;
  readonly document: Document.Parsed;
  readonly lines: LineCounter;
}

/** The YAML of a header, parsed when somebody first asks for it. */
export function taskHeaderOf(text: string): TaskHeader {
  let parsed: TaskHeader | null = null;
  const header = () => {
    parsed ??= parseTaskHeader(text);
    return parsed;
  };
  return {
    text,
    get document() {
      return header().document;
    },
    get lines() {
      return header().lines;
    },
  };
}

export function parseTaskHeader(text: string): TaskHeader {
  const lines = new LineCounter();
  const document = parseDocument(text, {
    version: '1.2',
    lineCounter: lines,
    prettyErrors: false,
    uniqueKeys: true,
    stringKeys: true,
  });
  return { text, document, lines };
}

const FIELD = /^([A-Za-z0-9_-]+):(?:[ \t]|$)/;
const VALUE = /^([ \t]*(?:-[ \t]+)?)([A-Za-z0-9_-]+):[ \t]+(.+)$/;

const isDamaged = ({ document }: TaskHeader): boolean =>
  document.errors.length > 0 || document.warnings.length > 0;

/** A line whose own value is not YAML (`title: One: two`), with that value quoted as written. */
function quoted(line: string): string {
  const [, lead = '', name = '', value = ''] = VALUE.exec(line) ?? [];
  if (name === '' || !isDamaged(parseTaskHeader(`${name}: ${value}`))) return line;
  return `${lead}${name}: ${JSON.stringify(value.trim())}`;
}

/** The lines of one field as they are, with their unreadable values quoted, or as one text. */
function mendedField(lines: readonly string[]): string[] {
  if (!isDamaged(parseTaskHeader(lines.join('\n')))) return [...lines];
  const byLine = lines.map(quoted);
  if (!isDamaged(parseTaskHeader(byLine.join('\n')))) return byLine;
  const [first = '', ...rest] = lines;
  const colon = first.indexOf(':');
  const value = [first.slice(colon + 1), ...rest].map((line) => line.trim()).join(' ');
  return [
    `${first.slice(0, colon)}: ${JSON.stringify(value.trim())}`,
    ...rest.map(() => ''),
  ];
}

/**
 * A damaged header with the damage kept to the field it is in.
 *
 * YAML reads on after an error, and one colon in a description then takes every field below it as
 * a part of that description: the task loses its journal, its waits and its priority to a sentence.
 * So each field is read apart, an unreadable one becomes the text that is written there, and a field
 * written twice keeps its first value. The lines stay where they were, so positions remain true. The
 * damage itself is reported from the header as it is written, never from this one.
 */
export function mendTaskHeader(header: TaskHeader): TaskHeader {
  if (!isDamaged(header)) return header;
  const fields: string[][] = [[]];
  for (const line of header.text.split('\n')) {
    if (FIELD.test(line)) fields.push([]);
    fields.at(-1)?.push(line);
  }
  const seen = new Set<string>();
  const mended = fields.flatMap((lines) => {
    const name = FIELD.exec(lines[0] ?? '')?.[1];
    if (name === undefined || seen.has(name)) return lines.map(() => '');
    seen.add(name);
    return mendedField(lines);
  });
  return parseTaskHeader(mended.join('\n'));
}
