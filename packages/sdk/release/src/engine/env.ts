import { readFile, stat } from 'node:fs/promises';
import { engineReservedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import { readEnvironmentFile, readEnvironmentText } from './environment-file-reading.ts';

/** One assignment emitted by the tolerant redaction reader; duplicate keys are kept, not overwritten. */
export interface EnvironmentFileEntry {
  readonly key: string;
  readonly value: string;
}

const KEY_CHAR = /^[A-Za-z0-9_.-]$/u;
const WHITESPACE = /^\s$/u;

function isLineBreak(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
}

function isHorizontalWhitespace(char: string): boolean {
  return char.length > 0 && !isLineBreak(char) && WHITESPACE.test(char);
}

function skipToLineEnd(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length && !isLineBreak(text[cursor] ?? '')) cursor += 1;
  return cursor;
}

function trailingEndsEntry(text: string, afterQuote: number): boolean {
  let cursor = afterQuote;
  while (cursor < text.length && isHorizontalWhitespace(text[cursor] ?? '')) cursor += 1;
  return cursor >= text.length || isLineBreak(text[cursor] ?? '') || text[cursor] === '#';
}

function doubleQuotedVariants(raw: string): string[] {
  const newlinesOnly = raw.replaceAll('\\n', '\n').replaceAll('\\r', '\r');
  let unescaped = '';
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i] ?? '';
    if (char === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1] ?? '';
      if (next === 'n') {
        unescaped += '\n';
        i += 1;
        continue;
      }
      if (next === 'r') {
        unescaped += '\r';
        i += 1;
        continue;
      }
      if (next === '"' || next === '\\') {
        unescaped += next;
        i += 1;
        continue;
      }
    }
    unescaped += char;
  }
  return [...new Set([newlinesOnly, unescaped, raw])];
}

function singleOrBacktickVariants(raw: string, quote: "'" | '`'): string[] {
  const unescaped = raw.replaceAll(`\\${quote}`, quote);
  return unescaped === raw ? [raw] : [raw, unescaped];
}

function scanQuotedValue(
  text: string,
  openIndex: number,
  quote: '"' | "'" | '`',
  openLineEnd: number,
): {
  readonly close: number;
  readonly nextCursor: number;
  readonly trailing: boolean;
} | null {
  let cursor = openIndex + 1;
  while (cursor < text.length) {
    const char = text[cursor] ?? '';
    if (char === '\\' && cursor + 1 < text.length) {
      if (quote === '"' || text[cursor + 1] === quote) {
        cursor += 2;
        continue;
      }
    }
    if (char === quote) {
      const cleanTail = trailingEndsEntry(text, cursor + 1);
      if (cursor < openLineEnd) {
        return { close: cursor, nextCursor: openLineEnd, trailing: !cleanTail };
      }
      if (cleanTail) {
        return {
          close: cursor,
          nextCursor: skipToLineEnd(text, cursor + 1),
          trailing: false,
        };
      }
      return null;
    }
    cursor += 1;
  }
  return null;
}

function firstSpacedHash(text: string): number {
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === '#' && isHorizontalWhitespace(text[i - 1] ?? '')) return i;
  }
  return -1;
}

function pushUnquotedValues(
  entries: EnvironmentFileEntry[],
  key: string,
  rawAfterSeparator: string,
): void {
  const hashIndex = rawAfterSeparator.indexOf('#');
  if (hashIndex === -1) {
    entries.push({ key, value: rawAfterSeparator.trim() });
    return;
  }
  const beforeHash = rawAfterSeparator.slice(0, hashIndex).trim();
  entries.push({ key, value: beforeHash });
  const precededBySpace =
    hashIndex > 0 && isHorizontalWhitespace(rawAfterSeparator[hashIndex - 1] ?? '');
  if (!precededBySpace) {
    const commentIndex = firstSpacedHash(rawAfterSeparator);
    const full = (
      commentIndex === -1 ? rawAfterSeparator : rawAfterSeparator.slice(0, commentIndex)
    ).trim();
    if (full !== beforeHash) entries.push({ key, value: full });
  }
}

/**
 * Tolerant, linear-time assignment extractor for release-log redaction only. Never throws on
 * malformed lines, keeps duplicate keys, handles single/double/backtick quotes (emitting unique
 * newline-only, fully unescaped, and raw double-quoted variants, plus raw and unescaped quote
 * escapes for single/backtick quotes, and also capturing the unquoted line when trailing text
 * follows a same-line closing quote), treats an unclosed quote as extending to the end of its
 * line so following assignments are not swallowed, and emits both the pre-`#` and inline-`#`
 * value when `#` is not preceded by horizontal whitespace.
 */
export function parseEnvironmentValuesForRedaction(text: string): EnvironmentFileEntry[] {
  const normalized = text.replace(/\r\n?/gu, '\n');
  const entries: EnvironmentFileEntry[] = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    while (cursor < normalized.length && WHITESPACE.test(normalized[cursor] ?? '')) {
      cursor += 1;
    }
    if (cursor >= normalized.length) break;
    if (normalized[cursor] === '#') {
      cursor = skipToLineEnd(normalized, cursor);
      continue;
    }
    if (
      normalized.startsWith('export', cursor) &&
      isHorizontalWhitespace(normalized[cursor + 6] ?? '')
    ) {
      let afterExport = cursor + 6;
      while (
        afterExport < normalized.length &&
        isHorizontalWhitespace(normalized[afterExport] ?? '')
      ) {
        afterExport += 1;
      }
      if (KEY_CHAR.test(normalized[afterExport] ?? '')) cursor = afterExport;
    }
    const keyStart = cursor;
    while (cursor < normalized.length && KEY_CHAR.test(normalized[cursor] ?? '')) {
      cursor += 1;
    }
    if (cursor === keyStart) {
      cursor = skipToLineEnd(normalized, cursor);
      continue;
    }
    const key = normalized.slice(keyStart, cursor);
    const afterKey = cursor;
    while (
      cursor < normalized.length &&
      isHorizontalWhitespace(normalized[cursor] ?? '')
    ) {
      cursor += 1;
    }
    const separator = normalized[cursor];
    if (separator === '=') {
      cursor += 1;
    } else if (
      separator === ':' &&
      cursor === afterKey &&
      isHorizontalWhitespace(normalized[cursor + 1] ?? '')
    ) {
      cursor += 1;
    } else {
      cursor = skipToLineEnd(normalized, cursor);
      continue;
    }
    const rawStart = cursor;
    const lineEnd = skipToLineEnd(normalized, rawStart);
    let valueStart = rawStart;
    while (valueStart < lineEnd && isHorizontalWhitespace(normalized[valueStart] ?? '')) {
      valueStart += 1;
    }
    const opener = valueStart < lineEnd ? normalized[valueStart] : undefined;
    if (opener === '"' || opener === "'" || opener === '`') {
      const scanned = scanQuotedValue(normalized, valueStart, opener, lineEnd);
      if (scanned !== null) {
        const raw = normalized.slice(valueStart + 1, scanned.close);
        const variants =
          opener === '"'
            ? doubleQuotedVariants(raw)
            : singleOrBacktickVariants(raw, opener);
        for (const value of variants) entries.push({ key, value });
        if (scanned.trailing) {
          pushUnquotedValues(entries, key, normalized.slice(rawStart, lineEnd));
        }
        cursor = scanned.nextCursor;
        continue;
      }
      pushUnquotedValues(entries, key, normalized.slice(valueStart + 1, lineEnd));
      cursor = lineEnd;
      continue;
    }
    pushUnquotedValues(entries, key, normalized.slice(rawStart, lineEnd));
    cursor = lineEnd;
  }
  return entries;
}

/** Maximum size accepted for a private runtime environment payload (256 KiB). */
export const PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES = 256 * 1024;

/**
 * Validate raw private runtime environment bytes without ever echoing secret values,
 * raw lines, or raw input bytes into error messages. The grammar is the application's
 * (`readEnvironmentText`); what is checked here besides is what a process environment cannot
 * carry (a NUL byte) and the names the engine sets itself.
 */
export async function validatePrivateRuntimeEnvironmentContent(
  bytes: Uint8Array,
  sourceLabel: string,
): Promise<Record<string, string>> {
  if (bytes.byteLength > PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES) {
    throw new Error(
      `environment-content-too-large: ${sourceLabel} exceeds ${PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES} bytes`,
    );
  }
  if (bytes.includes(0)) {
    throw new Error(
      `environment-content-invalid-encoding: ${sourceLabel} contains NUL byte`,
    );
  }
  const values = readEnvironmentText(bytes, sourceLabel);
  const reserved = engineReservedEnvironmentNames(Object.keys(values));
  if (reserved.length > 0) {
    throw new Error(
      `environment-content-reserved-name: ${sourceLabel} sets a name the engine reserves: ${reserved.join(', ')}`,
    );
  }
  return values;
}

/** Runtime configuration is a private regular file, including when commands have no `.env` link. */
export async function assertReleaseEnvironmentFile(
  environmentFile: string,
): Promise<void> {
  const environment = await stat(environmentFile);
  if (!environment.isFile()) {
    throw new Error(`Production environment is not a file: ${environmentFile}`);
  }
  if ((environment.mode & 0o777) !== 0o600) {
    throw new Error(`Production environment must have mode 0600: ${environmentFile}`);
  }
}

/**
 * The file's values without judging the file. Only the redaction of a release log reads it this
 * way: a log must hide whatever the file holds even when runtime work would refuse the file, so
 * it reads with `parseEnvironmentValuesForRedaction` (lossy UTF-8 decoding, duplicate keys kept,
 * malformed lines skipped). It is never the source of a value a process receives
 * (`readPrivateRuntimeEnvironment` is).
 */
export async function readEnvironmentFileValues(
  environmentFile: string,
): Promise<readonly EnvironmentFileEntry[]> {
  const bytes = await readFile(environmentFile);
  return parseEnvironmentValuesForRedaction(
    new TextDecoder('utf-8', { fatal: false }).decode(bytes),
  );
}

/**
 * The one reader of the private file for runtime work: a regular file with mode `0600`, read by
 * the application's grammar (`readEnvironmentFile`), that sets no engine-reserved name, read once
 * per operation and frozen. A line the application would refuse at its start is refused here,
 * before the release switches, by the file and the line's number and never its text.
 */
export async function readPrivateRuntimeEnvironment(
  environmentFile: string,
): Promise<PrivateRuntimeEnvironment> {
  await assertReleaseEnvironmentFile(environmentFile);
  const values = readEnvironmentFile(environmentFile);
  const reserved = engineReservedEnvironmentNames(Object.keys(values));
  if (reserved.length > 0)
    throw new Error(
      `Production environment sets a name the engine reserves: ${reserved.join(', ')} (${environmentFile})`,
    );
  return Object.freeze(values);
}
