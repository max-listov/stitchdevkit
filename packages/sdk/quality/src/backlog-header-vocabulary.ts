import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { frontmatterOf } from './backlog-contract-corpus.ts';

const HeaderMappingSchema = z.record(z.string(), z.unknown());
type HeaderMapping = Record<string, unknown>;

/** The header as YAML reads it, or `null` when it is not a mapping. */
export function headerMapping(text: string): HeaderMapping | null {
  try {
    const parsed = HeaderMappingSchema.safeParse(
      Bun.YAML.parse(frontmatterOf(text)) ?? {},
    );
    return parsed.success ? parsed.data : null;
  } catch {
    // tolerates: an unparseable header; the header shape check names that damage.
    return null;
  }
}

/** Zero-based line of a top-level key, searched inside the header only. */
function headerLineIndex(lines: readonly string[], text: string, field: string): number {
  const end = frontmatterOf(text).split('\n').length;
  return lines.findIndex(
    (line, at) => at > 0 && at <= end && line.startsWith(`${field}:`),
  );
}

/** The value as a finding names it: a scalar as written, or the YAML type of a collection. */
function tokenOf(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'object') return Array.isArray(value) ? 'list' : 'mapping';
  return String(value);
}

/**
 * One closed vocabulary of a header field: its value, and a repair only when it is provable.
 *
 * Read as YAML, never coerced, so an array, a boolean or a nested key is not taken for a word.
 * A replacement is written over the one line, keeping a trailing comment and the line ending,
 * and offered only when parsing the result proves that the field took the replacement and every
 * other header value survived — a scalar that is part of a block or an anchor is left alone.
 */
export function inspectHeaderVocabulary<Word extends string>(input: {
  text: string;
  field: string;
  vocabulary: z.ZodType<Word>;
  replacements: Readonly<Record<string, Word>>;
}):
  | { state: 'unreadable' }
  | { state: 'absent'; header: HeaderMapping }
  | { state: 'valid' }
  | {
      state: 'outside';
      line: number;
      token: string;
      replacement: Word | undefined;
      repair: { index: number; line: string } | null;
    } {
  const header = headerMapping(input.text);
  if (header === null) return { state: 'unreadable' };
  if (!Object.hasOwn(header, input.field)) return { state: 'absent', header };
  const value = header[input.field];
  if (input.vocabulary.safeParse(value).success) return { state: 'valid' };
  const replacement =
    typeof value === 'string' && Object.hasOwn(input.replacements, value)
      ? input.replacements[value]
      : undefined;
  const lines = input.text.split('\n');
  const index = headerLineIndex(lines, input.text, input.field);
  return {
    state: 'outside',
    line: index < 0 ? 1 : index + 1,
    token: tokenOf(value),
    replacement,
    repair:
      replacement === undefined || index < 0
        ? null
        : provenRepair(lines, index, input.field, replacement, header),
  };
}

function provenRepair(
  lines: readonly string[],
  index: number,
  field: string,
  replacement: string,
  header: HeaderMapping,
): { index: number; line: string } | null {
  const original = lines[index] ?? '';
  const ending = original.endsWith('\r') ? '\r' : '';
  const comment = /\s+#.*$/.exec(original.slice(0, original.length - ending.length));
  const line = `${field}: ${replacement}${comment?.[0] ?? ''}${ending}`;
  const candidate = headerMapping(lines.with(index, line).join('\n'));
  const without = (mapping: HeaderMapping) =>
    Object.fromEntries(Object.entries(mapping).filter(([key]) => key !== field));
  return candidate !== null &&
    candidate[field] === replacement &&
    isDeepStrictEqual(without(header), without(candidate))
    ? { index, line }
    : null;
}
