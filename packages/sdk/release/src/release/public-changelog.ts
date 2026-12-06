import { z } from 'zod';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';
import {
  extractChangelogSummary,
  ReleaseSummaryPolicySchema,
  validateChangelogSummary,
} from './changelog-summary.ts';
import {
  checkSplitBulletLists,
  classifyBreakingCalibreRefusal,
  collectOutsideBreakingMarkers,
  collectSoftWarnings,
  validateSubsections,
} from './public-changelog-rules.ts';
import {
  classifyRelativeTarget,
  extractLinksWithOffset,
  hasSubstantiveContent,
  maskHtmlComments,
  parseSubsectionsAndItems,
  scanChangelogFences,
  scanMarkdownLinksOnLine,
  scanTopLevelHeadings,
  stripHtmlComments,
  stripTrailingCr,
  TOP_BULLET_RE,
} from './public-changelog-scan.ts';

/** Default headline length soft warning threshold (characters, with markdown link URLs stripped). */
export const DEFAULT_BULLET_LENGTH_SOFT_LIMIT = 300;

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

export const PublicChangelogRelativeLinkSchema = z.strictObject({
  line: z.number().int().positive(),
  label: z.string(),
  rawTarget: z.string().min(1),
  path: z.string().min(1),
  anchor: z.string(),
  rootRelative: z.boolean(),
});
export type PublicChangelogRelativeLink = z.infer<
  typeof PublicChangelogRelativeLinkSchema
>;

export const PublicChangelogBulletItemSchema = z.strictObject({
  line: z.number().int().positive(),
  text: z.string(),
});
export type PublicChangelogBulletItem = z.infer<typeof PublicChangelogBulletItemSchema>;

export const PublicChangelogSubsectionSchema = z.strictObject({
  heading: z.string().min(1),
  line: z.number().int().positive(),
  body: z.string(),
  items: z.array(PublicChangelogBulletItemSchema),
});
export type PublicChangelogSubsection = z.infer<typeof PublicChangelogSubsectionSchema>;

export const PublicChangelogBreakingMarkerSchema = z.strictObject({
  line: z.number().int().positive(),
  kind: z.enum([
    'breaking-heading',
    'warning-heading',
    'removed-section',
    'leading-breaking',
    'who-must-act',
  ]),
  sectionHeading: z.string().nullable(),
  text: z.string(),
});
export type PublicChangelogBreakingMarker = z.infer<
  typeof PublicChangelogBreakingMarkerSchema
>;

export const PublicChangelogRuleContextSchema = z.strictObject({
  version: z.string().min(1),
  previousVersion: z.string().min(1).nullable(),
  date: z.string().nullable(),
  headingLine: z.number().int().positive(),
  sectionBody: z.string(),
  summary: z.string().nullable(),
  hasBreaking: z.boolean(),
  breakingMarkers: z.array(PublicChangelogBreakingMarkerSchema),
  sections: z.array(PublicChangelogSubsectionSchema),
  relativeLinks: z.array(PublicChangelogRelativeLinkSchema),
});
export type PublicChangelogRuleContext = z.infer<typeof PublicChangelogRuleContextSchema>;

export const PublicChangelogPolicySchema = z.strictObject({
  summary: ReleaseSummaryPolicySchema.optional(),
  sections: z.enum(['required', 'optional']).optional(),
  allowedHeadings: z.array(z.string().min(1)).min(1).optional(),
  requireDate: z.boolean().optional(),
  requireBreakingAudience: z.boolean().optional(),
  enforceVersionCalibre: z.boolean().optional(),
  forbidSplitBulletLists: z.boolean().optional(),
  forbidCyrillic: z.boolean().optional(),
  bulletLengthSoftLimit: z.number().int().positive().nullable().optional(),
  warnUnlinkedDocPaths: z.boolean().optional(),
  warnUnlinkedAdrReferences: z.boolean().optional(),
});
export type PublicChangelogPolicy = z.infer<typeof PublicChangelogPolicySchema>;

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

export interface RewriteChangelogRelativeLinksOptions {
  readonly repository: string;
  readonly ref: string;
  readonly linkBaseDir?: string;
  readonly githubOrigin?: string;
}

export type RelativePathResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'root-relative' | 'escapes-root' };

const CYRILLIC_RE = /[\u0400-\u04FF]/;
const GITHUB_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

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

function isValidGithubSlug(slug: string): boolean {
  if (!GITHUB_SLUG_RE.test(slug)) return false;
  const [owner, repo] = slug.split('/');
  return (
    owner !== undefined &&
    repo !== undefined &&
    owner !== '.' &&
    owner !== '..' &&
    repo !== '.' &&
    repo !== '..'
  );
}

/**
 * Rewrite relative markdown links outside code fences and inline code spans to absolute
 * GitHub blob URLs pinned to `ref`, resolving paths against `linkBaseDir`.
 */
export function rewriteChangelogRelativeLinks(
  markdown: string,
  options: RewriteChangelogRelativeLinksOptions,
): string {
  if (!isValidGithubSlug(options.repository)) {
    throw new Error(
      `changelog-relative-link-invalid: repository must be a valid GitHub owner/repo slug (got ${JSON.stringify(options.repository)})`,
    );
  }
  const ref = options.ref.trim();
  if (ref.length === 0 || /\s|\.\./.test(ref)) {
    throw new Error(
      `changelog-relative-link-invalid: ref must be a non-empty Git ref without whitespace or ".." (got ${JSON.stringify(options.ref)})`,
    );
  }
  const origin = (options.githubOrigin ?? 'https://github.com').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(origin)) {
    throw new Error(
      `changelog-relative-link-invalid: githubOrigin must be an http(s) origin (got ${JSON.stringify(options.githubOrigin)})`,
    );
  }
  const baseDir = options.linkBaseDir ?? '';
  const rawLines = markdown.split('\n');
  const fences = scanChangelogFences(rawLines);
  const maskedLines = maskHtmlComments(rawLines, fences.prose);
  const rewrittenLines: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i] ?? '';
    if (fences.prose[i] !== true) {
      rewrittenLines.push(rawLine);
      continue;
    }
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    const maskedLine = maskedLines[i] ?? line;
    const links = scanMarkdownLinksOnLine(maskedLine, i + 1);
    if (links.length === 0) {
      rewrittenLines.push(rawLine);
      continue;
    }
    let out = '';
    let cursor = 0;
    for (const link of links) {
      const classified = classifyRelativeTarget(link.rawTarget);
      if (classified === null) continue;
      if (classified.rootRelative) {
        throw new Error(
          `changelog-relative-link-invalid: line ${link.line}: root-relative link ${JSON.stringify(link.rawTarget)} is not allowed; use a path relative to the changelog`,
        );
      }
      const resolved = resolveChangelogRelativePath(baseDir, classified.path);
      if (!resolved.ok) {
        throw new Error(
          `changelog-relative-link-invalid: line ${link.line}: relative link ${JSON.stringify(link.rawTarget)} escapes repository root from ${JSON.stringify(baseDir || '.')}`,
        );
      }
      const encodedPath = resolved.path.replaceAll(' ', '%20');
      const replacement = `${origin}/${options.repository}/blob/${ref}/${encodedPath}${classified.query}${classified.anchor}`;
      out += line.slice(cursor, link.rawDestinationStart);
      out += replacement;
      cursor = link.rawDestinationEnd;
    }
    out += line.slice(cursor);
    rewrittenLines.push(hasCr ? `${out}\r` : out);
  }
  return rewrittenLines.join('\n');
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

function validateRelativeLinkPaths(
  relativeLinks: readonly PublicChangelogRelativeLink[],
  linkBaseDir: string | undefined,
  findings: PublicChangelogFinding[],
): void {
  for (const link of relativeLinks) {
    if (link.rootRelative) {
      findings.push({
        severity: 'error',
        code: 'invalid-relative-link',
        line: link.line,
        message: `root-relative link ${JSON.stringify(link.rawTarget)} is not allowed; use a path relative to the changelog`,
      });
    } else if (linkBaseDir !== undefined) {
      const resolved = resolveChangelogRelativePath(linkBaseDir, link.path);
      if (!resolved.ok) {
        findings.push({
          severity: 'error',
          code: 'invalid-relative-link',
          line: link.line,
          message: `relative link ${JSON.stringify(link.rawTarget)} escapes repository root from ${JSON.stringify(linkBaseDir || '.')}`,
        });
      }
    }
  }
}

/**
 * Validate a single version section of a public Keep a Changelog 2.0.0 markdown document.
 * Pure and browser-safe: performs no filesystem or process I/O.
 */
export function validatePublicChangelogSection(
  input: ValidatePublicChangelogSectionInput,
): PublicChangelogValidation {
  const parsedPolicy =
    input.policy === undefined ? {} : PublicChangelogPolicySchema.parse(input.policy);
  const summaryPolicy = parsedPolicy.summary ?? 'required';
  const sectionsPolicy = parsedPolicy.sections ?? 'required';
  const allowedHeadings =
    parsedPolicy.allowedHeadings ?? PUBLIC_CHANGELOG_SECTION_HEADINGS;
  const requireDate = parsedPolicy.requireDate ?? false;
  const requireBreakingAudience = parsedPolicy.requireBreakingAudience ?? true;
  const enforceVersionCalibre = parsedPolicy.enforceVersionCalibre ?? true;
  const forbidSplitBulletLists = parsedPolicy.forbidSplitBulletLists ?? true;
  const forbidCyrillic = parsedPolicy.forbidCyrillic ?? true;
  const bulletLengthSoftLimit =
    parsedPolicy.bulletLengthSoftLimit === undefined
      ? DEFAULT_BULLET_LENGTH_SOFT_LIMIT
      : parsedPolicy.bulletLengthSoftLimit;
  const warnUnlinkedDocPaths = parsedPolicy.warnUnlinkedDocPaths ?? true;
  const warnUnlinkedAdrReferences = parsedPolicy.warnUnlinkedAdrReferences ?? true;

  const findings: PublicChangelogFinding[] = [];
  const allLines = input.markdown.split('\n');
  const docFences = scanChangelogFences(allLines);
  if (docFences.unclosed) {
    findings.push({
      severity: 'error',
      code: 'unclosed-code-fence',
      ...(docFences.unclosedLine === null ? {} : { line: docFences.unclosedLine }),
      message: `unclosed fenced code block opened at line ${docFences.unclosedLine ?? 1}`,
    });
    return buildResult(input.version, null, null, null, false, null, findings, [], null);
  }

  const headings = scanTopLevelHeadings(allLines, docFences.prose);
  const matches = headings.filter((entry) => entry.version === input.version);
  if (matches.length === 0) {
    findings.push({
      severity: 'error',
      code: 'missing-version-section',
      message: `changelog has no "## ${input.version}" section`,
    });
    return buildResult(input.version, null, null, null, false, null, findings, [], null);
  }
  if (matches.length > 1) {
    findings.push({
      severity: 'error',
      code: 'duplicate-version-section',
      line: matches[1]?.line,
      message: `version ${input.version} is declared multiple times (lines ${matches.map((entry) => entry.line).join(', ')})`,
    });
    return buildResult(input.version, null, null, null, false, null, findings, [], null);
  }

  const target = matches[0];
  if (target === undefined) {
    return buildResult(input.version, null, null, null, false, null, findings, [], null);
  }
  const targetHeadingIdx = headings.indexOf(target);
  const nextHeading = headings[targetHeadingIdx + 1];
  const sectionStart = target.index + 1;
  const sectionEnd = nextHeading === undefined ? allLines.length : nextHeading.index;

  let previousVersion: string | null = null;
  if (input.previousVersion !== undefined) {
    previousVersion = input.previousVersion;
  } else {
    for (let idx = targetHeadingIdx + 1; idx < headings.length; idx += 1) {
      const candidate = headings[idx]?.version;
      if (
        candidate !== undefined &&
        candidate !== input.version &&
        SemanticVersionSchema.safeParse(candidate).success
      ) {
        previousVersion = candidate;
        break;
      }
    }
  }

  if (requireDate && target.date === null) {
    findings.push({
      severity: 'error',
      code: 'missing-release-date',
      line: target.line,
      message: `heading for ${input.version} must include a valid ISO release date (YYYY-MM-DD)`,
    });
  }

  const sectionLines = allLines.slice(sectionStart, sectionEnd);
  const sectionProse = docFences.prose.slice(sectionStart, sectionEnd);
  const sectionOpenedInfo = docFences.openedInfo.slice(sectionStart, sectionEnd);
  const rawSectionBody = sectionLines.map(stripTrailingCr).join('\n').trim();
  const { stripped: strippedLines, commentOnly } = stripHtmlComments(
    sectionLines,
    sectionProse,
  );
  const strippedBody = strippedLines.join('\n');

  if (!hasSubstantiveContent(strippedBody, sectionProse, sectionOpenedInfo)) {
    findings.push({
      severity: 'error',
      code: 'empty-release-notes',
      line: target.line,
      message: `section for ${input.version} contains no substantive release notes`,
    });
  }

  const summary = extractChangelogSummary(strippedBody);
  if (summaryPolicy === 'required' || summary !== null) {
    const summaryVerdict = validateChangelogSummary(summary);
    if (summaryVerdict.status === 'invalid') {
      findings.push({
        severity: 'error',
        code: 'invalid-summary',
        line: target.line,
        message: `${summaryVerdict.code}: ${summaryVerdict.message}`,
      });
    }
  }

  const parsed = parseSubsectionsAndItems(
    sectionLines,
    strippedLines,
    sectionProse,
    sectionStart,
  );
  for (const emptyLine of parsed.emptySubsectionHeadingLines) {
    findings.push({
      severity: 'error',
      code: 'unknown-section-heading',
      line: emptyLine,
      message: 'empty "###" heading is not allowed',
    });
  }
  for (const emptyAreaLine of parsed.emptyAreaHeadingLines) {
    findings.push({
      severity: 'error',
      code: 'empty-area-heading',
      line: emptyAreaLine,
      message: 'empty "####" area heading is not allowed',
    });
  }

  if (sectionsPolicy === 'required') {
    if (parsed.sections.length === 0) {
      findings.push({
        severity: 'error',
        code: 'missing-section-heading',
        line: target.line,
        message: `section for ${input.version} must include at least one "### <Section>" heading (${allowedHeadings.join(', ')})`,
      });
    }
    const orphanBullet = parsed.preambleLines.find(
      (entry) => entry.prose && TOP_BULLET_RE.test(entry.text),
    );
    if (orphanBullet !== undefined) {
      findings.push({
        severity: 'error',
        code: 'orphaned-top-level-bullets',
        line: orphanBullet.line,
        message:
          'top-level bullets must appear under a "### <Section>" heading, not before the first section',
      });
    }
  }

  const breakingMarkers: PublicChangelogBreakingMarker[] = [];
  validateSubsections(
    parsed.sections,
    { allowedHeadings, requireBreakingAudience },
    findings,
    breakingMarkers,
  );
  collectOutsideBreakingMarkers(
    strippedLines,
    sectionProse,
    sectionStart,
    findings,
    breakingMarkers,
  );

  const hasBreaking = breakingMarkers.length > 0;
  if (enforceVersionCalibre && hasBreaking) {
    const calibreRefusal = classifyBreakingCalibreRefusal(
      input.version,
      previousVersion,
      input.previousVersion === null,
    );
    if (calibreRefusal !== null) {
      const fromText =
        previousVersion === null
          ? input.version
          : `${previousVersion} -> ${input.version}`;
      findings.push({
        severity: 'error',
        code: calibreRefusal,
        line: target.line,
        message:
          calibreRefusal === 'breaking-in-patch'
            ? `patch release (${fromText}) cannot contain breaking changes or a non-empty "### Removed" section`
            : `minor release (${fromText}) at >=1.0.0 cannot contain breaking changes or a non-empty "### Removed" section; bump major version`,
      });
    }
  }

  if (forbidSplitBulletLists) {
    checkSplitBulletLists(
      sectionLines,
      sectionProse,
      commentOnly,
      sectionStart,
      findings,
    );
  }

  if (forbidCyrillic) {
    for (let idx = target.index; idx < sectionEnd; idx += 1) {
      if (CYRILLIC_RE.test(allLines[idx] ?? '')) {
        findings.push({
          severity: 'error',
          code: 'non-english-cyrillic',
          line: idx + 1,
          message: `line ${idx + 1} contains Cyrillic text; public changelogs must be written in English`,
        });
      }
    }
  }

  const relativeLinks = extractLinksWithOffset(strippedLines, sectionProse, sectionStart);
  validateRelativeLinkPaths(relativeLinks, input.linkBaseDir, findings);

  collectSoftWarnings(
    strippedLines,
    sectionProse,
    sectionStart,
    { bulletLengthSoftLimit, warnUnlinkedDocPaths, warnUnlinkedAdrReferences },
    findings,
  );

  const context: PublicChangelogRuleContext = {
    version: input.version,
    previousVersion,
    date: target.date,
    headingLine: target.line,
    sectionBody: rawSectionBody,
    summary,
    hasBreaking,
    breakingMarkers,
    sections: parsed.sections,
    relativeLinks,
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
    target.date,
    summary,
    hasBreaking,
    rawSectionBody,
    findings,
    relativeLinks,
    context,
  );
}
