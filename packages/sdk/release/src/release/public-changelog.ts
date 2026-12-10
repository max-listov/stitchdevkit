import { z } from 'zod';
import {
  type PublicChangelogPolicy,
  type PublicChangelogRelativeLink,
  PublicChangelogRelativeLinkSchema,
  type PublicChangelogRuleContext,
  PublicChangelogRuleContextSchema,
  type RelativePathResolution,
  type RewriteChangelogRelativeLinksOptions,
} from './public-changelog-contract.ts';
import {
  maskHtmlComments,
  scanChangelogFences,
  stripHtmlComments,
  stripTrailingCr,
} from './public-changelog-fences.ts';
import { extractLinksWithOffset } from './public-changelog-links.ts';
import {
  normalizeRewriteOptions,
  rewriteProseLineRelativeLinks,
} from './public-changelog-rewrite.ts';
import {
  locateTargetChangelogSection,
  resolvePreviousChangelogVersion,
} from './public-changelog-scan.ts';
import {
  evaluateChangelogSectionBody,
  resolvePublicChangelogPolicy,
} from './public-changelog-validate.ts';

/** Canonical Keep a Changelog 2.0.0 section vocabulary for public release changelogs. */
export const PublicChangelogSectionHeadingSchema = z.enum([
  '⚠️ Breaking changes',
  'Security',
  'Highlights',
  'Added',
  'Changed',
  'Deprecated',
  'Removed',
  'Fixed',
]);
export type PublicChangelogSectionHeading = z.infer<
  typeof PublicChangelogSectionHeadingSchema
>;

export const PUBLIC_CHANGELOG_SECTION_HEADINGS: readonly PublicChangelogSectionHeading[] =
  PublicChangelogSectionHeadingSchema.options;

export const PublicChangelogSeveritySchema = z.enum(['error', 'warning']);
export type PublicChangelogSeverity = z.infer<typeof PublicChangelogSeveritySchema>;

export const PublicChangelogFindingSchema = z.strictObject({
  severity: PublicChangelogSeveritySchema,
  code: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string().min(1),
});
export type PublicChangelogFinding = z.infer<typeof PublicChangelogFindingSchema>;

export const PublicChangelogValidationSchema = z.strictObject({
  ok: z.boolean(),
  version: z.string().min(1),
  previousVersion: z.string().min(1).nullable(),
  date: z.string().nullable(),
  summary: z.string().nullable(),
  hasBreaking: z.boolean(),
  sectionBody: z.string().nullable(),
  errors: z.array(PublicChangelogFindingSchema),
  warnings: z.array(PublicChangelogFindingSchema),
  findings: z.array(PublicChangelogFindingSchema),
  relativeLinks: z.array(PublicChangelogRelativeLinkSchema),
  context: PublicChangelogRuleContextSchema.nullable(),
});
export type PublicChangelogValidation = z.infer<typeof PublicChangelogValidationSchema>;

export type PublicChangelogRule = (
  context: PublicChangelogRuleContext,
) => readonly PublicChangelogFinding[];

export type AsyncPublicChangelogRule = (
  context: PublicChangelogRuleContext,
) => Promise<readonly PublicChangelogFinding[]> | readonly PublicChangelogFinding[];

export interface ValidatePublicChangelogSectionInput {
  readonly markdown: string;
  readonly version: string;
  readonly previousVersion?: string | null;
  readonly linkBaseDir?: string;
  readonly policy?: PublicChangelogPolicy;
  readonly extraRules?: readonly PublicChangelogRule[];
}

/**
 * Pure POSIX normalization of a changelog relative link target against a repo-relative `baseDir`.
 * Refuses root-relative `/...` targets and `..` traversals escaping the repository root.
 */
export function resolveChangelogRelativePath(
  baseDir: string,
  targetPath: string,
): RelativePathResolution {
  const normalizedTarget = targetPath.replaceAll('\\', '/');
  if (normalizedTarget.startsWith('/')) {
    return { ok: false, reason: 'root-relative' };
  }
  const normalizedBase = baseDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const stack: string[] = [];
  if (normalizedBase.length > 0 && normalizedBase !== '.') {
    for (const segment of normalizedBase.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') {
        if (stack.length === 0) return { ok: false, reason: 'escapes-root' };
        stack.pop();
      } else {
        stack.push(segment);
      }
    }
  }
  for (const segment of normalizedTarget.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return { ok: false, reason: 'escapes-root' };
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  if (stack.length === 0) return { ok: false, reason: 'escapes-root' };
  return { ok: true, path: stack.join('/') };
}

/**
 * Extract all relative (and forbidden root-relative) markdown links outside fenced code blocks,
 * HTML comments and inline code spans, preserving backticked link labels.
 */
export function extractChangelogRelativeLinks(
  markdown: string,
): PublicChangelogRelativeLink[] {
  const lines = markdown.split('\n');
  const fences = scanChangelogFences(lines);
  const { stripped } = stripHtmlComments(lines, fences.prose);
  return extractLinksWithOffset(stripped, fences.prose, 0);
}

/**
 * Rewrite relative markdown links outside code fences and inline code spans to absolute
 * GitHub blob URLs pinned to `ref`, resolving paths against `linkBaseDir`.
 */
export function rewriteChangelogRelativeLinks(
  markdown: string,
  options: RewriteChangelogRelativeLinksOptions,
): string {
  const { origin, ref, baseDir } = normalizeRewriteOptions(options);
  const rawLines = markdown.split('\n');
  const fences = scanChangelogFences(rawLines);
  const maskedLines = maskHtmlComments(rawLines, fences.prose);
  return rawLines
    .map((rawLine, i) => {
      if (fences.prose[i] !== true) return rawLine;
      return rewriteProseLineRelativeLinks({
        rawLine,
        maskedLine: maskedLines[i] ?? stripTrailingCr(rawLine),
        lineNumber: i + 1,
        repository: options.repository,
        origin,
        ref,
        baseDir,
        resolvePath: resolveChangelogRelativePath,
      });
    })
    .join('\n');
}

function buildResult(
  version: string,
  previousVersion: string | null,
  date: string | null,
  summary: string | null,
  hasBreaking: boolean,
  sectionBody: string | null,
  findings: PublicChangelogFinding[],
  relativeLinks: PublicChangelogRelativeLink[],
  context: PublicChangelogRuleContext | null,
): PublicChangelogValidation {
  const errors = findings.filter((item) => item.severity === 'error');
  const warnings = findings.filter((item) => item.severity === 'warning');
  return {
    ok: errors.length === 0,
    version,
    previousVersion,
    date,
    summary,
    hasBreaking,
    sectionBody,
    errors,
    warnings,
    findings,
    relativeLinks,
    context,
  };
}

/**
 * Validate a single version section of a public Keep a Changelog 2.0.0 markdown document.
 * Pure and browser-safe: performs no filesystem or process I/O.
 */
export function validatePublicChangelogSection(
  input: ValidatePublicChangelogSectionInput,
): PublicChangelogValidation {
  const policy = resolvePublicChangelogPolicy(
    input.policy,
    PUBLIC_CHANGELOG_SECTION_HEADINGS,
  );
  const findings: PublicChangelogFinding[] = [];
  const located = locateTargetChangelogSection(input.markdown, input.version, findings);
  if (located === null) {
    return buildResult(input.version, null, null, null, false, null, findings, [], null);
  }
  const previousVersion = resolvePreviousChangelogVersion({
    explicitPreviousVersion: input.previousVersion,
    version: input.version,
    headings: located.headings,
    targetHeadingIdx: located.targetHeadingIdx,
  });
  if (policy.requireDate && located.target.date === null) {
    findings.push({
      severity: 'error',
      code: 'missing-release-date',
      line: located.target.line,
      message: `heading for ${input.version} must include a valid ISO release date (YYYY-MM-DD)`,
    });
  }
  const evaluated = evaluateChangelogSectionBody({
    version: input.version,
    previousVersion,
    explicitNullPrevious: input.previousVersion === null,
    target: located.target,
    sectionStart: located.sectionStart,
    sectionEnd: located.sectionEnd,
    allLines: located.allLines,
    prose: located.prose,
    openedInfo: located.openedInfo,
    policy,
    linkBaseDir: input.linkBaseDir,
    resolvePath: resolveChangelogRelativePath,
    findings,
  });
  const context: PublicChangelogRuleContext = {
    version: input.version,
    previousVersion,
    date: located.target.date,
    headingLine: located.target.line,
    sectionBody: evaluated.rawSectionBody,
    summary: evaluated.summary,
    hasBreaking: evaluated.hasBreaking,
    breakingMarkers: evaluated.breakingMarkers,
    sections: evaluated.sections,
    relativeLinks: evaluated.relativeLinks,
  };
  if (input.extraRules !== undefined) {
    for (const rule of input.extraRules) {
      for (const extra of rule(context)) {
        findings.push(PublicChangelogFindingSchema.parse(extra));
      }
    }
  }
  return buildResult(
    input.version,
    previousVersion,
    located.target.date,
    evaluated.summary,
    evaluated.hasBreaking,
    evaluated.rawSectionBody,
    findings,
    evaluated.relativeLinks,
    context,
  );
}
