import {
  MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE,
  splitLeadingChangelogSummary,
  validateChangelogSummary,
} from './changelog-summary.ts';
import {
  DEFAULT_BULLET_LENGTH_SOFT_LIMIT,
  type PublicChangelogPolicy,
  PublicChangelogPolicySchema,
  type PublicChangelogRelativeLink,
  type RelativePathResolution,
} from './public-changelog-contract.ts';
import { stripHtmlComments, stripTrailingCr } from './public-changelog-fences.ts';
import { extractLinksWithOffset } from './public-changelog-links.ts';
import {
  checkSplitBulletLists,
  classifyBreakingCalibreRefusal,
  collectOutsideBreakingMarkers,
  collectSoftWarnings,
  type RuleBreakingMarker,
  type RuleFinding,
  validateSubsections,
} from './public-changelog-rules.ts';
import {
  hasSubstantiveContent,
  parseSubsectionsAndItems,
  type ScannedSubsection,
  TOP_BULLET_RE,
} from './public-changelog-scan.ts';

const CYRILLIC_RE = /[\u0400-\u04FF]/;

interface ResolvedChangelogPolicy {
  summaryPolicy: 'required' | 'optional';
  sectionsPolicy: 'required' | 'optional';
  allowedHeadings: readonly string[];
  requireDate: boolean;
  requireBreakingAudience: boolean;
  enforceVersionCalibre: boolean;
  forbidSplitBulletLists: boolean;
  forbidCyrillic: boolean;
  bulletLengthSoftLimit: number | null;
  warnUnlinkedDocPaths: boolean;
  warnUnlinkedAdrReferences: boolean;
}

/** Resolve explicit and default validation policy values. */
export function resolvePublicChangelogPolicy(
  policy: PublicChangelogPolicy | undefined,
  defaultHeadings: readonly string[],
): ResolvedChangelogPolicy {
  const parsed = policy === undefined ? {} : PublicChangelogPolicySchema.parse(policy);
  return {
    summaryPolicy: parsed.summary ?? 'required',
    sectionsPolicy: parsed.sections ?? 'required',
    allowedHeadings: parsed.allowedHeadings ?? defaultHeadings,
    requireDate: parsed.requireDate ?? false,
    requireBreakingAudience: parsed.requireBreakingAudience ?? true,
    enforceVersionCalibre: parsed.enforceVersionCalibre ?? true,
    forbidSplitBulletLists: parsed.forbidSplitBulletLists ?? true,
    forbidCyrillic: parsed.forbidCyrillic ?? true,
    bulletLengthSoftLimit:
      parsed.bulletLengthSoftLimit === undefined
        ? DEFAULT_BULLET_LENGTH_SOFT_LIMIT
        : parsed.bulletLengthSoftLimit,
    warnUnlinkedDocPaths: parsed.warnUnlinkedDocPaths ?? true,
    warnUnlinkedAdrReferences: parsed.warnUnlinkedAdrReferences ?? true,
  };
}

function validateSectionHeadingStructure(input: {
  version: string;
  targetLine: number;
  sectionsPolicy: 'required' | 'optional';
  allowedHeadings: readonly string[];
  sections: readonly ScannedSubsection[];
  emptySubsectionHeadingLines: readonly number[];
  emptyAreaHeadingLines: readonly number[];
  preambleLines: readonly { line: number; text: string; prose: boolean }[];
  findings: RuleFinding[];
}): void {
  for (const emptyLine of input.emptySubsectionHeadingLines) {
    input.findings.push({
      severity: 'error',
      code: 'unknown-section-heading',
      line: emptyLine,
      message: 'empty "###" heading is not allowed',
    });
  }
  for (const emptyAreaLine of input.emptyAreaHeadingLines) {
    input.findings.push({
      severity: 'error',
      code: 'empty-area-heading',
      line: emptyAreaLine,
      message: 'empty "####" area heading is not allowed',
    });
  }
  if (input.sectionsPolicy !== 'required') return;
  if (input.sections.length === 0) {
    input.findings.push({
      severity: 'error',
      code: 'missing-section-heading',
      line: input.targetLine,
      message: `section for ${input.version} must include at least one "### <Section>" heading (${input.allowedHeadings.join(', ')})`,
    });
  }
  const orphanBullet = input.preambleLines.find(
    (entry) => entry.prose && TOP_BULLET_RE.test(entry.text),
  );
  if (orphanBullet !== undefined) {
    input.findings.push({
      severity: 'error',
      code: 'orphaned-top-level-bullets',
      line: orphanBullet.line,
      message:
        'top-level bullets must appear under a "### <Section>" heading, not before the first section',
    });
  }
}

function validateBreakingVersionCalibre(input: {
  version: string;
  previousVersion: string | null;
  explicitNullPrevious: boolean;
  targetLine: number;
  findings: RuleFinding[];
}): void {
  const calibreRefusal = classifyBreakingCalibreRefusal(
    input.version,
    input.previousVersion,
    input.explicitNullPrevious,
  );
  if (calibreRefusal === null) return;
  const fromText =
    input.previousVersion === null
      ? input.version
      : `${input.previousVersion} -> ${input.version}`;
  input.findings.push({
    severity: 'error',
    code: calibreRefusal,
    line: input.targetLine,
    message:
      calibreRefusal === 'breaking-in-patch'
        ? `patch release (${fromText}) cannot contain breaking changes or a non-empty "### Removed" section`
        : `minor release (${fromText}) at >=1.0.0 cannot contain breaking changes or a non-empty "### Removed" section; bump major version`,
  });
}

function validateEnglishChangelogLines(
  allLines: readonly string[],
  startIndex: number,
  endIndex: number,
  findings: RuleFinding[],
): void {
  for (let idx = startIndex; idx < endIndex; idx += 1) {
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

function validateRelativeLinkPaths(
  relativeLinks: readonly PublicChangelogRelativeLink[],
  linkBaseDir: string | undefined,
  resolvePath: (baseDir: string, targetPath: string) => RelativePathResolution,
  findings: RuleFinding[],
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
      const resolved = resolvePath(linkBaseDir, link.path);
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

/** Evaluate a single target version section body against all structural and semantic rules. */
export function evaluateChangelogSectionBody(input: {
  version: string;
  previousVersion: string | null;
  explicitNullPrevious: boolean;
  target: { index: number; line: number; date: string | null };
  sectionStart: number;
  sectionEnd: number;
  allLines: readonly string[];
  prose: readonly boolean[];
  openedInfo: readonly (string | null)[];
  policy: ResolvedChangelogPolicy;
  linkBaseDir: string | undefined;
  resolvePath: (baseDir: string, targetPath: string) => RelativePathResolution;
  findings: RuleFinding[];
}): {
  rawSectionBody: string;
  summary: string | null;
  hasBreaking: boolean;
  breakingMarkers: RuleBreakingMarker[];
  sections: ScannedSubsection[];
  relativeLinks: PublicChangelogRelativeLink[];
} {
  const sectionLines = input.allLines.slice(input.sectionStart, input.sectionEnd);
  const sectionProse = input.prose.slice(input.sectionStart, input.sectionEnd);
  const sectionOpenedInfo = input.openedInfo.slice(input.sectionStart, input.sectionEnd);
  const rawSectionBody = sectionLines.map(stripTrailingCr).join('\n').trim();
  const { stripped: strippedLines, commentOnly } = stripHtmlComments(
    sectionLines,
    sectionProse,
  );
  const strippedBody = strippedLines.join('\n');

  if (!hasSubstantiveContent(strippedBody, sectionProse, sectionOpenedInfo)) {
    input.findings.push({
      severity: 'error',
      code: 'empty-release-notes',
      line: input.target.line,
      message: `section for ${input.version} contains no substantive release notes`,
    });
  }

  const leadingSummary = splitLeadingChangelogSummary(strippedBody);
  const summary = leadingSummary.summary;
  if (input.policy.summaryPolicy === 'required' || summary !== null) {
    const summaryVerdict = validateChangelogSummary(summary);
    if (summaryVerdict.status === 'invalid') {
      input.findings.push({
        severity: 'error',
        code: 'invalid-summary',
        line: input.target.line,
        message: `${summaryVerdict.code}: ${summaryVerdict.message}`,
      });
    } else if (
      input.policy.summaryPolicy === 'required' &&
      leadingSummary.hasExtraLeadingParagraph
    ) {
      input.findings.push({
        severity: 'error',
        code: 'invalid-summary',
        line: input.target.line,
        message: MULTIPLE_SUMMARY_PARAGRAPHS_MESSAGE,
      });
    }
  }

  const parsed = parseSubsectionsAndItems(
    sectionLines,
    strippedLines,
    sectionProse,
    input.sectionStart,
  );
  validateSectionHeadingStructure({
    version: input.version,
    targetLine: input.target.line,
    sectionsPolicy: input.policy.sectionsPolicy,
    allowedHeadings: input.policy.allowedHeadings,
    sections: parsed.sections,
    emptySubsectionHeadingLines: parsed.emptySubsectionHeadingLines,
    emptyAreaHeadingLines: parsed.emptyAreaHeadingLines,
    preambleLines: parsed.preambleLines,
    findings: input.findings,
  });

  const breakingMarkers: RuleBreakingMarker[] = [];
  validateSubsections(
    parsed.sections,
    {
      allowedHeadings: input.policy.allowedHeadings,
      requireBreakingAudience: input.policy.requireBreakingAudience,
    },
    input.findings,
    breakingMarkers,
  );
  collectOutsideBreakingMarkers(
    strippedLines,
    sectionProse,
    input.sectionStart,
    input.findings,
    breakingMarkers,
  );

  const hasBreaking = breakingMarkers.length > 0;
  if (input.policy.enforceVersionCalibre && hasBreaking) {
    validateBreakingVersionCalibre({
      version: input.version,
      previousVersion: input.previousVersion,
      explicitNullPrevious: input.explicitNullPrevious,
      targetLine: input.target.line,
      findings: input.findings,
    });
  }

  if (input.policy.forbidSplitBulletLists) {
    checkSplitBulletLists(
      sectionLines,
      sectionProse,
      commentOnly,
      input.sectionStart,
      input.findings,
    );
  }
  if (input.policy.forbidCyrillic) {
    validateEnglishChangelogLines(
      input.allLines,
      input.target.index,
      input.sectionEnd,
      input.findings,
    );
  }

  const relativeLinks = extractLinksWithOffset(
    strippedLines,
    sectionProse,
    input.sectionStart,
  );
  validateRelativeLinkPaths(
    relativeLinks,
    input.linkBaseDir,
    input.resolvePath,
    input.findings,
  );
  collectSoftWarnings(
    strippedLines,
    sectionProse,
    input.sectionStart,
    {
      bulletLengthSoftLimit: input.policy.bulletLengthSoftLimit,
      warnUnlinkedDocPaths: input.policy.warnUnlinkedDocPaths,
      warnUnlinkedAdrReferences: input.policy.warnUnlinkedAdrReferences,
    },
    input.findings,
  );

  return {
    rawSectionBody,
    summary,
    hasBreaking,
    breakingMarkers,
    sections: parsed.sections,
    relativeLinks,
  };
}
