import { z } from 'zod';
import { scanMarkdownFences } from '../../../src/markdown-fence.ts';

/** Minimum character length of a release summary paragraph. */
export const CHANGELOG_SUMMARY_MIN_CHARS = 10;

/** Maximum character length of a release summary paragraph. */
export const CHANGELOG_SUMMARY_MAX_CHARS = 160;

/**
 * Whether a release unit requires a leading plain-text summary paragraph under its changelog
 * version heading. Fleet default is `'required'`; a unit may explicitly opt into `'optional'`
 * while still validating format and length whenever a summary paragraph is present.
 */
export const ReleaseSummaryPolicySchema = z.enum(['required', 'optional']);
export type ReleaseSummaryPolicy = z.infer<typeof ReleaseSummaryPolicySchema>;

export const ChangelogSummaryIssueCodeSchema = z.enum([
  'missing',
  'too-short',
  'too-long',
  'placeholder',
  'contains-backticks',
  'contains-markdown-link',
  'contains-url',
  'contains-heading-or-list',
  'contains-control-chars',
]);
export type ChangelogSummaryIssueCode = z.infer<typeof ChangelogSummaryIssueCodeSchema>;

export const ChangelogSummaryValidationSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('valid'),
    text: z.string().min(CHANGELOG_SUMMARY_MIN_CHARS).max(CHANGELOG_SUMMARY_MAX_CHARS),
  }),
  z.strictObject({
    status: z.literal('invalid'),
    code: ChangelogSummaryIssueCodeSchema,
    message: z.string().min(1),
  }),
]);
export type ChangelogSummaryValidation = z.infer<typeof ChangelogSummaryValidationSchema>;

const BLOCK_START = /^(?: {0,3}(?:#{1,6}(?:[\t ]|$)|[-*+][\t ]|\d+[.)][\t ]|>|\|))/u;
const THEMATIC_BREAK =
  /^ {0,3}(?:-[\t ]*){3,}$|^ {0,3}(?:\*[\t ]*){3,}$|^ {0,3}(?:_[\t ]*){3,}$/u;
const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const MARKDOWN_LINK = /\[[^\]]+\]\([^)]+\)/u;
const RAW_URL = /https?:\/\//iu;
const INLINE_HEADING = /(?:^|\s)#{1,6}\s/u;
const PLACEHOLDER_TOKENS = new Set([
  'todo',
  'tbd',
  'wip',
  'tba',
  'pending',
  'none',
  'n/a',
  'placeholder',
  'fixme',
  'changes',
  'updates',
  'misc',
  '...',
  '…',
]);

/**
 * Extract the leading plain-text summary paragraph from a changelog version section body.
 *
 * Works identically on sections from `readChangelogSections` (which already strip
 * `release-tasks` blocks) and on raw markdown section bodies from `product-changelog.ts`.
 * Returns `null` when the section begins directly with a heading, bullet list, code fence,
 * blockquote, table or thematic break.
 */
export function extractChangelogSummary(notes: string): string | null {
  const lines = notes.replace(/\r\n?/g, '\n').split('\n');
  const fences = scanMarkdownFences(lines);
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (fences.prose[index] === false) {
      if (fences.openedInfo[index] === 'release-tasks') {
        index += 1;
        while (
          index < lines.length &&
          fences.prose[index] === false &&
          fences.openedInfo[index] === null
        )
          index += 1;
        continue;
      }
      return null;
    }
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    break;
  }

  if (index >= lines.length) return null;
  const first = lines[index] ?? '';
  if (BLOCK_START.test(first) || THEMATIC_BREAK.test(first)) return null;

  const paragraph: string[] = [];
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (fences.prose[index] === false) break;
    if (line.trim() === '') break;
    if (BLOCK_START.test(line) || THEMATIC_BREAK.test(line)) break;
    paragraph.push(line.trim());
    index += 1;
  }

  const joined = paragraph.join(' ').replace(/\s+/gu, ' ').trim();
  return joined.length > 0 ? joined : null;
}

/**
 * Validate an extracted release summary paragraph against the deterministic release-notes
 * contract: single plain-text paragraph of 10–160 characters without markdown links, backticks,
 * raw URLs, headings, lists, placeholders or control characters.
 */
export function validateChangelogSummary(
  summary: string | null | undefined,
): ChangelogSummaryValidation {
  if (summary === null || summary === undefined) {
    return {
      status: 'invalid',
      code: 'missing',
      message: `missing leading summary paragraph (${CHANGELOG_SUMMARY_MIN_CHARS}–${CHANGELOG_SUMMARY_MAX_CHARS} characters) before headings or bullet lists`,
    };
  }
  if (CONTROL_CHARS.test(summary)) {
    return {
      status: 'invalid',
      code: 'contains-control-chars',
      message:
        'summary paragraph must be plain single-line text without control characters',
    };
  }
  const normalized = summary.trim();
  if (normalized.length === 0) {
    return {
      status: 'invalid',
      code: 'missing',
      message: `missing leading summary paragraph (${CHANGELOG_SUMMARY_MIN_CHARS}–${CHANGELOG_SUMMARY_MAX_CHARS} characters) before headings or bullet lists`,
    };
  }
  if (normalized.includes('`')) {
    return {
      status: 'invalid',
      code: 'contains-backticks',
      message: 'summary paragraph must be plain text without inline code backticks',
    };
  }
  if (MARKDOWN_LINK.test(normalized)) {
    return {
      status: 'invalid',
      code: 'contains-markdown-link',
      message: 'summary paragraph must be plain text without markdown links',
    };
  }
  if (RAW_URL.test(normalized)) {
    return {
      status: 'invalid',
      code: 'contains-url',
      message: 'summary paragraph must be plain text without raw URLs',
    };
  }
  if (
    BLOCK_START.test(normalized) ||
    THEMATIC_BREAK.test(normalized) ||
    INLINE_HEADING.test(normalized)
  ) {
    return {
      status: 'invalid',
      code: 'contains-heading-or-list',
      message: 'summary paragraph must not contain markdown headings or list items',
    };
  }
  const lowered = normalized
    .replace(/[.!?]+$/u, '')
    .trim()
    .toLowerCase();
  if (
    PLACEHOLDER_TOKENS.has(lowered) ||
    PLACEHOLDER_TOKENS.has(normalized.toLowerCase())
  ) {
    return {
      status: 'invalid',
      code: 'placeholder',
      message: `summary paragraph cannot be a placeholder (${JSON.stringify(normalized)})`,
    };
  }
  if (normalized.length < CHANGELOG_SUMMARY_MIN_CHARS) {
    return {
      status: 'invalid',
      code: 'too-short',
      message: `summary paragraph is ${normalized.length} characters (minimum ${CHANGELOG_SUMMARY_MIN_CHARS})`,
    };
  }
  if (normalized.length > CHANGELOG_SUMMARY_MAX_CHARS) {
    return {
      status: 'invalid',
      code: 'too-long',
      message: `summary paragraph is ${normalized.length} characters (maximum ${CHANGELOG_SUMMARY_MAX_CHARS}); shorten it instead of truncating`,
    };
  }
  return { status: 'valid', text: normalized };
}
