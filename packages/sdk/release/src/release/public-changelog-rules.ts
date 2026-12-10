import {
  compareSemanticVersions,
  SemanticVersionSchema,
} from '../../../src/semantic-version.ts';
import {
  scanChangelogFences,
  stripHtmlComments,
  stripTrailingCr,
} from './public-changelog-fences.ts';
import { scanMarkdownLinksOnLine } from './public-changelog-links.ts';
import {
  type ScannedSubsection,
  SUB_BULLET_RE,
  SUBSECTION_HEADING_RE,
  subsectionHasContent,
  TOP_BULLET_RE,
} from './public-changelog-scan.ts';

export interface RuleFinding {
  severity: 'error' | 'warning';
  code: string;
  line?: number;
  message: string;
}

export interface RuleBreakingMarker {
  line: number;
  kind:
    | 'breaking-heading'
    | 'warning-heading'
    | 'removed-section'
    | 'leading-breaking'
    | 'who-must-act';
  sectionHeading: string | null;
  text: string;
}

const BREAKING_HEADING = '⚠️ Breaking changes';
const SECURITY_HEADING = 'Security';
const REMOVED_HEADING = 'Removed';

const WARNING_HEADING_RE = /^#{2,6}[ \t]*⚠/u;
const WHO_MUST_ACT_STRICT_RE = /^\*\*Who must act:\*\*[ \t]+\S/;
const LEADING_WHO_MUST_ACT_RE =
  /^(?:[-*][ \t]+)?(?:\*\*Who must act:\*\*|\*\*Who must act\*\*[ \t]*:|Who must act[ \t]*:)/i;
const LEADING_BREAKING_RE =
  /^(?:[-*][ \t]+)?(?:(?:\*\*|__)Breaking(?:\s+changes?)?:?(?:\*\*|__)|Breaking(?:\s+changes?)?[ \t]*[:!—–-]|Breaking[ \t]+changes?\b)/i;
const RAW_URL_RE = /https?:\/\/[^\s)<>]+/giu;
const UNLINKED_DOC_PATH_RE =
  /`(?:\.\.?\/)*docs\/[A-Za-z0-9._/-]+\.md(?:#[A-Za-z0-9._-]+)?`|(?<![\w./`-])(?:\.\.?\/)*docs\/[A-Za-z0-9._/-]+\.md(?:#[A-Za-z0-9._-]+)?(?=$|[^\w./-]|\.(?:$|[^A-Za-z0-9_-]))/gu;
const UNLINKED_ADR_RE = /\bADR(?:[ \t#-]\d+)\b/gu;

function parseSemverCore(version: string): readonly [bigint, bigint, bigint] | null {
  if (!SemanticVersionSchema.safeParse(version).success) return null;
  const withoutBuild = version.split('+')[0] ?? '';
  const core = withoutBuild.split('-')[0] ?? '';
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const [major, minor, patch] = parts;
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return [BigInt(major), BigInt(minor), BigInt(patch)];
}

export function classifyBreakingCalibreRefusal(
  version: string,
  previousVersion: string | null,
  explicitNullPrevious: boolean,
): 'breaking-in-patch' | 'breaking-in-minor' | null {
  const curr = parseSemverCore(version);
  if (curr === null) return null;
  const [cMaj, cMin, cPat] = curr;
  if (previousVersion !== null) {
    const prev = parseSemverCore(previousVersion);
    if (prev === null) return null;
    if (compareSemanticVersions(version, previousVersion) <= 0) return null;
    const [pMaj, pMin, pPat] = prev;
    if (cMaj > pMaj) return null;
    if (cMaj === pMaj && cMin > pMin) {
      return cMaj >= 1n ? 'breaking-in-minor' : null;
    }
    if (cMaj === pMaj && cMin === pMin && cPat > pPat) {
      return cMaj >= 1n || cMin >= 1n ? 'breaking-in-patch' : null;
    }
    if (cMaj === pMaj && cMin === pMin && cPat === pPat) {
      /* Prerelease-to-final graduation (e.g. 0.304.1-rc.1 → 0.304.1 or 1.2.0-rc.1 → 1.2.0) keeps the core calibre. */
      if (cMaj >= 1n) {
        if (cPat > 0n) return 'breaking-in-patch';
        if (cMin > 0n) return 'breaking-in-minor';
        return null;
      }
      if (cMin >= 1n && cPat > 0n) return 'breaking-in-patch';
      return null;
    }
    return null;
  }
  if (explicitNullPrevious) return null;
  if (cMaj >= 1n) {
    if (cPat > 0n) return 'breaking-in-patch';
    if (cMin > 0n) return 'breaking-in-minor';
    return null;
  }
  if (cMin >= 1n && cPat > 0n) return 'breaking-in-patch';
  return null;
}

export function validateSubsections(
  sections: readonly ScannedSubsection[],
  options: {
    allowedHeadings: readonly string[];
    requireBreakingAudience: boolean;
  },
  findings: RuleFinding[],
  breakingMarkers: RuleBreakingMarker[],
): void {
  const allowedSet = new Set<string>(options.allowedHeadings);
  const seenSections = new Set<string>();

  for (let idx = 0; idx < sections.length; idx += 1) {
    const sec = sections[idx];
    if (sec === undefined) continue;
    if (!allowedSet.has(sec.heading)) {
      findings.push({
        severity: 'error',
        code: 'unknown-section-heading',
        line: sec.line,
        message: `unknown changelog section "### ${sec.heading}"; allowed sections: ${options.allowedHeadings.join(', ')}`,
      });
    }
    if (seenSections.has(sec.heading)) {
      findings.push({
        severity: 'error',
        code: 'duplicate-section-heading',
        line: sec.line,
        message: `duplicate changelog section "### ${sec.heading}"`,
      });
    }
    seenSections.add(sec.heading);

    const hasContent = subsectionHasContent(sec.body);
    if (!hasContent) {
      findings.push({
        severity: 'error',
        code: 'empty-section',
        line: sec.line,
        message: `changelog section "### ${sec.heading}" is empty`,
      });
    }

    if (sec.heading === BREAKING_HEADING) {
      if (idx > 0) {
        findings.push({
          severity: 'error',
          code: 'breaking-section-not-first',
          line: sec.line,
          message: `"### ${BREAKING_HEADING}" must be the first section when present`,
        });
      }
      breakingMarkers.push({
        line: sec.line,
        kind: 'breaking-heading',
        sectionHeading: sec.heading,
        text: `### ${sec.heading}`,
      });
      if (options.requireBreakingAudience) {
        const breakingLines = sec.body.split('\n');
        const breakingFences = scanChangelogFences(breakingLines);
        const { stripped: breakingStripped } = stripHtmlComments(
          breakingLines,
          breakingFences.prose,
        );
        const hasAudience = breakingStripped.some(
          (line, bIdx) =>
            breakingFences.prose[bIdx] === true && WHO_MUST_ACT_STRICT_RE.test(line),
        );
        if (!hasAudience) {
          findings.push({
            severity: 'error',
            code: 'missing-breaking-audience',
            line: sec.line,
            message: `"### ${BREAKING_HEADING}" must include a "**Who must act:** <audience>" line`,
          });
        }
        if (sec.items.length === 0) {
          findings.push({
            severity: 'error',
            code: 'empty-breaking-section',
            line: sec.line,
            message: `"### ${BREAKING_HEADING}" must contain at least one bullet item`,
          });
        }
      }
    }

    if (sec.heading === SECURITY_HEADING) {
      const earlierNonBreaking = sections
        .slice(0, idx)
        .find(
          (prev) =>
            prev.heading !== BREAKING_HEADING && prev.heading !== SECURITY_HEADING,
        );
      if (earlierNonBreaking !== undefined) {
        findings.push({
          severity: 'error',
          code: 'security-section-order',
          line: sec.line,
          message: `"### ${SECURITY_HEADING}" must precede "### ${earlierNonBreaking.heading}"`,
        });
      }
    }

    if (sec.heading === REMOVED_HEADING && hasContent) {
      breakingMarkers.push({
        line: sec.line,
        kind: 'removed-section',
        sectionHeading: sec.heading,
        text: `### ${sec.heading}`,
      });
    }
  }
}

export function collectOutsideBreakingMarkers(
  strippedLines: readonly string[],
  sectionProse: readonly boolean[],
  sectionStart: number,
  findings: RuleFinding[],
  breakingMarkers: RuleBreakingMarker[],
): void {
  let activeSectionHeading: string | null = null;
  for (let i = 0; i < strippedLines.length; i += 1) {
    if (sectionProse[i] !== true) continue;
    const fileLine = sectionStart + i + 1;
    const line = strippedLines[i] ?? '';
    const subMatch = SUBSECTION_HEADING_RE.exec(line);
    if (subMatch !== null) {
      const headingText = (subMatch[1] ?? '').trim();
      activeSectionHeading = headingText.length > 0 ? headingText : null;
      if (activeSectionHeading !== BREAKING_HEADING && WARNING_HEADING_RE.test(line)) {
        breakingMarkers.push({
          line: fileLine,
          kind: 'warning-heading',
          sectionHeading: activeSectionHeading,
          text: line.trim(),
        });
        findings.push({
          severity: 'error',
          code: 'breaking-outside-breaking-section',
          line: fileLine,
          message: `warning heading ${JSON.stringify(line.trim())} must use "### ${BREAKING_HEADING}"`,
        });
      }
      continue;
    }
    if (activeSectionHeading === BREAKING_HEADING) continue;
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (WARNING_HEADING_RE.test(trimmed)) {
      breakingMarkers.push({
        line: fileLine,
        kind: 'warning-heading',
        sectionHeading: activeSectionHeading,
        text: trimmed,
      });
      findings.push({
        severity: 'error',
        code: 'breaking-outside-breaking-section',
        line: fileLine,
        message: `breaking warning heading ${JSON.stringify(trimmed)} appears outside "### ${BREAKING_HEADING}"`,
      });
    } else if (LEADING_WHO_MUST_ACT_RE.test(trimmed)) {
      breakingMarkers.push({
        line: fileLine,
        kind: 'who-must-act',
        sectionHeading: activeSectionHeading,
        text: trimmed,
      });
      findings.push({
        severity: 'error',
        code: 'breaking-outside-breaking-section',
        line: fileLine,
        message: `"Who must act" notice at line ${fileLine} must appear under "### ${BREAKING_HEADING}"`,
      });
    } else if (LEADING_BREAKING_RE.test(trimmed)) {
      breakingMarkers.push({
        line: fileLine,
        kind: 'leading-breaking',
        sectionHeading: activeSectionHeading,
        text: trimmed,
      });
      findings.push({
        severity: 'error',
        code: 'breaking-outside-breaking-section',
        line: fileLine,
        message: `breaking change callout at line ${fileLine} must appear under "### ${BREAKING_HEADING}"`,
      });
    }
  }
}

export function checkSplitBulletLists(
  sectionLines: readonly string[],
  sectionProse: readonly boolean[],
  commentOnly: ReadonlySet<number>,
  lineOffset: number,
  findings: RuleFinding[],
): void {
  let lastKind:
    | 'none'
    | 'heading'
    | 'prose'
    | 'top-bullet-simple'
    | 'top-bullet-rich'
    | 'sub-bullet'
    | 'fence' = 'none';
  let pendingBlanks: number[] = [];

  for (let i = 0; i < sectionLines.length; i += 1) {
    if (commentOnly.has(i)) continue;
    const fileLine = lineOffset + i + 1;
    const line = stripTrailingCr(sectionLines[i] ?? '');
    if (sectionProse[i] !== true) {
      lastKind = 'fence';
      pendingBlanks = [];
      continue;
    }
    if (line.trim() === '') {
      pendingBlanks.push(fileLine);
      continue;
    }
    if (/^#{3,6}(?:[ \t]|$)/.test(line)) {
      lastKind = 'heading';
      pendingBlanks = [];
      continue;
    }
    if (SUB_BULLET_RE.test(line)) {
      lastKind = 'sub-bullet';
      pendingBlanks = [];
      continue;
    }
    if (TOP_BULLET_RE.test(line)) {
      if (pendingBlanks.length > 0 && lastKind === 'top-bullet-simple') {
        for (const blankLine of pendingBlanks) {
          findings.push({
            severity: 'error',
            code: 'split-bullet-list',
            line: blankLine,
            message: `blank line at line ${blankLine} splits sibling top-level bullets into separate lists`,
          });
        }
      }
      lastKind = 'top-bullet-simple';
      pendingBlanks = [];
      continue;
    }
    if (/^[ \t]+\S/.test(line)) {
      if (pendingBlanks.length > 0 && lastKind === 'top-bullet-simple') {
        lastKind = 'top-bullet-rich';
      } else if (
        lastKind !== 'top-bullet-simple' &&
        lastKind !== 'top-bullet-rich' &&
        lastKind !== 'sub-bullet' &&
        lastKind !== 'fence'
      ) {
        lastKind = 'prose';
      }
      pendingBlanks = [];
      continue;
    }
    lastKind = 'prose';
    pendingBlanks = [];
  }
}

function maskLinksAndUrlsForWarnings(line: string, lineNumber: number): string {
  const links = scanMarkdownLinksOnLine(line, lineNumber);
  let masked = line;
  if (links.length > 0) {
    let out = '';
    let cursor = 0;
    for (const link of links) {
      out += line.slice(cursor, link.start);
      out += ' '.repeat(link.end - link.start);
      cursor = link.end;
    }
    out += line.slice(cursor);
    masked = out;
  }
  return masked.replace(RAW_URL_RE, (match) => ' '.repeat(match.length));
}

function measureBulletHeadline(text: string, lineNumber: number): number {
  const links = scanMarkdownLinksOnLine(text, lineNumber);
  if (links.length === 0) return text.trim().length;
  let out = '';
  let cursor = 0;
  for (const link of links) {
    out += text.slice(cursor, link.start);
    out += `[${link.label}]`;
    cursor = link.end;
  }
  out += text.slice(cursor);
  return out.trim().length;
}

export function collectSoftWarnings(
  strippedLines: readonly string[],
  sectionProse: readonly boolean[],
  lineOffset: number,
  policy: {
    bulletLengthSoftLimit: number | null;
    warnUnlinkedDocPaths: boolean;
    warnUnlinkedAdrReferences: boolean;
  },
  findings: RuleFinding[],
): void {
  for (let i = 0; i < strippedLines.length; i += 1) {
    if (sectionProse[i] !== true) continue;
    const fileLine = lineOffset + i + 1;
    const line = strippedLines[i] ?? '';
    if (policy.bulletLengthSoftLimit !== null) {
      const bullet = TOP_BULLET_RE.exec(line);
      if (bullet !== null) {
        const headlineLen = measureBulletHeadline(bullet[1] ?? '', fileLine);
        if (headlineLen > policy.bulletLengthSoftLimit) {
          findings.push({
            severity: 'warning',
            code: 'bullet-too-long',
            line: fileLine,
            message: `top-level bullet headline is ${headlineLen} characters (soft limit ${policy.bulletLengthSoftLimit}); shorten the headline and move details to indented sub-bullets`,
          });
        }
      }
    }
    if (!policy.warnUnlinkedDocPaths && !policy.warnUnlinkedAdrReferences) continue;
    const masked = maskLinksAndUrlsForWarnings(line, fileLine);
    if (policy.warnUnlinkedDocPaths) {
      UNLINKED_DOC_PATH_RE.lastIndex = 0;
      let match = UNLINKED_DOC_PATH_RE.exec(masked);
      while (match !== null) {
        const token = match[0].trim();
        findings.push({
          severity: 'warning',
          code: 'unlinked-doc-path',
          line: fileLine,
          message: `unlinked documentation path ${JSON.stringify(token)}; link it with a relative markdown link`,
        });
        match = UNLINKED_DOC_PATH_RE.exec(masked);
      }
    }
    if (policy.warnUnlinkedAdrReferences) {
      UNLINKED_ADR_RE.lastIndex = 0;
      let match = UNLINKED_ADR_RE.exec(masked);
      while (match !== null) {
        findings.push({
          severity: 'warning',
          code: 'unlinked-adr-reference',
          line: fileLine,
          message: `unlinked ADR reference ${JSON.stringify(match[0])}; link it to its ADR document`,
        });
        match = UNLINKED_ADR_RE.exec(masked);
      }
    }
  }
}
