import { z } from 'zod';
import { scanMarkdownFences } from '../../../src/markdown-fence.ts';

/** Minimum character length of a release summary paragraph. */
export const CHANGELOG_SUMMARY_MIN_CHARS = 10;

/** Maximum character length of a release summary paragraph: room for up to three spoken sentences. */
export const CHANGELOG_SUMMARY_MAX_CHARS = 300;

/** What the paragraph has to say; every refusal about it and the readiness rule repeat these words. */
const CHANGELOG_SUMMARY_GUIDANCE =
  'say what was wrong or missing and what a person has now, in one to three sentences, without file names or internal terms: it is read aloud when the release goes out';

/** The paragraph a refusal asks for: its kind, its bounds and what it says. */
export const CHANGELOG_SUMMARY_REQUEST = `plain-text summary paragraph (${CHANGELOG_SUMMARY_MIN_CHARS}–${CHANGELOG_SUMMARY_MAX_CHARS} characters; ${CHANGELOG_SUMMARY_GUIDANCE})`;

/** Canonical refusal detail when a section declares two consecutive leading summary paragraphs. */
export const MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE =
  'multiple-summary-paragraphs: keep a single leading summary paragraph before headings or bullet lists';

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

/** Parsed leading structure of a changelog version section body. */
interface LeadingChangelogSummarySplit {
  /** Leading `release-tasks` fenced blocks that appeared before any prose. */
  leadingReleaseTasks: string[];
  /** Comment-only HTML comment blocks (`<!-- ... -->`) that appeared before the leading summary. */
  leadingComments: string[];
  /** Normalized single-line leading summary paragraph, or `null` when absent. */
  summary: string | null;
  /** Original (trimmed) leading summary paragraph text, or `null` when absent. */
  summaryRaw: string | null;
  /** Remaining body after the leading summary (or after leading blocks when no summary exists). */
  rest: string;
  /**
   * Whether a second plain-text prose paragraph follows the leading summary before any heading,
   * list, non-`release-tasks` code fence, blockquote, table or thematic break.
   */
  hasExtraLeadingParagraph: boolean;
}

function consumeReleaseTasksFence(
  lines: readonly string[],
  fences: ReturnType<typeof scanMarkdownFences>,
  startIndex: number,
): { nextIndex: number; text: string } | null {
  if (
    fences.prose[startIndex] !== false ||
    fences.openedInfo[startIndex] !== 'release-tasks'
  ) {
    return null;
  }
  let index = startIndex + 1;
  while (
    index < lines.length &&
    fences.prose[index] === false &&
    fences.openedInfo[index] === null
  ) {
    index += 1;
  }
  return {
    nextIndex: index,
    text: lines.slice(startIndex, index).join('\n'),
  };
}

function consumeHtmlComment(
  lines: readonly string[],
  prose: readonly boolean[],
  startIndex: number,
): { nextIndex: number; text: string } | null {
  const firstTrimmed = (lines[startIndex] ?? '').trim();
  if (!firstTrimmed.startsWith('<!--')) return null;
  let index = startIndex;
  let inComment = true;
  let cursor = 4;
  let current = firstTrimmed;
  while (index < lines.length && prose[index] === true) {
    while (cursor < current.length) {
      if (inComment) {
        const closeAt = current.indexOf('-->', cursor);
        if (closeAt === -1) {
          cursor = current.length;
          break;
        }
        inComment = false;
        cursor = closeAt + 3;
      } else {
        const remaining = current.slice(cursor).trimStart();
        if (remaining === '') {
          cursor = current.length;
          break;
        }
        if (!remaining.startsWith('<!--')) return null;
        inComment = true;
        cursor = current.length - remaining.length + 4;
      }
    }
    if (!inComment) {
      return {
        nextIndex: index + 1,
        text: lines
          .slice(startIndex, index + 1)
          .join('\n')
          .trim(),
      };
    }
    index += 1;
    if (index < lines.length && prose[index] === true) {
      current = (lines[index] ?? '').trim();
      cursor = 0;
    }
  }
  /* Unclosed HTML comment runs to the end of prose, matching stripHtmlComments. */
  return {
    nextIndex: index,
    text: lines.slice(startIndex, index).join('\n').trim(),
  };
}

/**
 * Split a changelog version section body into its leading `release-tasks`/comment blocks,
 * optional single leading plain-text summary paragraph, remaining body, and whether an extra
 * consecutive plain-text paragraph follows the summary.
 */
export function splitLeadingChangelogSummary(
  notes: string,
): LeadingChangelogSummarySplit {
  const lines = notes.replace(/\r\n?/g, '\n').split('\n');
  const fences = scanMarkdownFences(lines);
  const leadingReleaseTasks: string[] = [];
  const leadingComments: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const tasks = consumeReleaseTasksFence(lines, fences, index);
    if (tasks !== null) {
      leadingReleaseTasks.push(tasks.text);
      index = tasks.nextIndex;
      continue;
    }
    if (fences.prose[index] === false) {
      return {
        leadingReleaseTasks,
        leadingComments,
        summary: null,
        summaryRaw: null,
        rest: lines.slice(index).join('\n').trim(),
        hasExtraLeadingParagraph: false,
      };
    }
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    const comment = consumeHtmlComment(lines, fences.prose, index);
    if (comment !== null) {
      leadingComments.push(comment.text);
      index = comment.nextIndex;
      continue;
    }
    break;
  }

  if (index >= lines.length) {
    return {
      leadingReleaseTasks,
      leadingComments,
      summary: null,
      summaryRaw: null,
      rest: '',
      hasExtraLeadingParagraph: false,
    };
  }
  const first = lines[index] ?? '';
  if (BLOCK_START.test(first) || THEMATIC_BREAK.test(first)) {
    return {
      leadingReleaseTasks,
      leadingComments,
      summary: null,
      summaryRaw: null,
      rest: lines.slice(index).join('\n').trim(),
      hasExtraLeadingParagraph: false,
    };
  }

  const rawParagraph: string[] = [];
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (fences.prose[index] === false) break;
    if (line.trim() === '') break;
    if (BLOCK_START.test(line) || THEMATIC_BREAK.test(line)) break;
    if (consumeHtmlComment(lines, fences.prose, index) !== null) break;
    rawParagraph.push(line);
    index += 1;
  }

  const summaryRaw = rawParagraph.join('\n').trim();
  const joined = rawParagraph
    .map((line) => line.trim())
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const rest = lines.slice(index).join('\n').trim();

  let probe = index;
  let hasExtraLeadingParagraph = false;
  while (probe < lines.length) {
    const line = lines[probe] ?? '';
    const tasks = consumeReleaseTasksFence(lines, fences, probe);
    if (tasks !== null) {
      probe = tasks.nextIndex;
      continue;
    }
    if (fences.prose[probe] === false) break;
    if (line.trim() === '') {
      probe += 1;
      continue;
    }
    const comment = consumeHtmlComment(lines, fences.prose, probe);
    if (comment !== null) {
      probe = comment.nextIndex;
      continue;
    }
    if (!BLOCK_START.test(line) && !THEMATIC_BREAK.test(line)) {
      hasExtraLeadingParagraph = true;
    }
    break;
  }

  return {
    leadingReleaseTasks,
    leadingComments,
    summary: joined.length > 0 ? joined : null,
    summaryRaw: summaryRaw.length > 0 ? summaryRaw : null,
    rest,
    hasExtraLeadingParagraph,
  };
}

/**
 * Extract the leading plain-text summary paragraph from a changelog version section body.
 *
 * Works identically on sections from `readChangelogSections` (which already strip
 * `release-tasks` blocks) and on raw markdown section bodies from `product-changelog.ts`.
 * Returns `null` when the section begins directly with a heading, bullet list, code fence,
 * blockquote, table or thematic break.
 */
export function extractChangelogSummary(notes: string): string | null {
  return splitLeadingChangelogSummary(notes).summary;
}

/**
 * Validate an extracted release summary paragraph against the deterministic release-notes
 * contract: single plain-text paragraph within the two bounds above, without markdown links, backticks,
 * raw URLs, headings, lists, placeholders or control characters.
 */
export function validateChangelogSummary(
  summary: string | null | undefined,
): ChangelogSummaryValidation {
  if (summary === null || summary === undefined) {
    return {
      status: 'invalid',
      code: 'missing',
      message: `missing leading ${CHANGELOG_SUMMARY_REQUEST} before headings or bullet lists`,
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
      message: `missing leading ${CHANGELOG_SUMMARY_REQUEST} before headings or bullet lists`,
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
      message: `summary paragraph is ${normalized.length} characters (minimum ${CHANGELOG_SUMMARY_MIN_CHARS}); ${CHANGELOG_SUMMARY_GUIDANCE}`,
    };
  }
  if (normalized.length > CHANGELOG_SUMMARY_MAX_CHARS) {
    return {
      status: 'invalid',
      code: 'too-long',
      message: `summary paragraph is ${normalized.length} characters (maximum ${CHANGELOG_SUMMARY_MAX_CHARS}); shorten it instead of truncating: ${CHANGELOG_SUMMARY_GUIDANCE}`,
    };
  }
  return { status: 'valid', text: normalized };
}
