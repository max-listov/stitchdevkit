import { z } from 'zod';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';
import {
  scanChangelogFences,
  stripHtmlComments,
  stripTrailingCr,
} from './public-changelog-fences.ts';

export interface TopLevelHeading {
  readonly index: number;
  readonly line: number;
  readonly version: string;
  readonly date: string | null;
}

export interface ScannedBulletItem {
  readonly line: number;
  readonly text: string;
}

export interface ScannedSubsection {
  readonly heading: string;
  readonly line: number;
  readonly body: string;
  readonly items: ScannedBulletItem[];
}

export const SUBSECTION_HEADING_RE = /^###(?:[ \t]+(.*?))?[ \t]*$/;
export const AREA_HEADING_RE = /^####(?:[ \t]+(.*?))?[ \t]*$/;
export const TOP_BULLET_RE = /^[-*][ \t]+(.*)$/;
export const SUB_BULLET_RE = /^[ \t]+[-*][ \t]+/;
const VERSION_HEADING_RE = /^##[ \t]+(?:\[([^\]\s]+)\](?:\([^)]*\))?|([^\s[\]()]+))(.*)$/;
const ISO_DATE_IN_HEADING_RE = /(?:^|[\s—–(-])(\d{4}-\d{2}-\d{2})(?=$|[\s)—–-])/;
const PLACEHOLDER_ONLY_RE =
  /^(?:todo|tbd|wip|tba|pending|none|n\/a|placeholder|coming soon|\.\.\.|…)[.!\s]*$/i;

export function scanTopLevelHeadings(
  lines: readonly string[],
  prose: readonly boolean[],
): TopLevelHeading[] {
  const headings: TopLevelHeading[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (prose[i] !== true) continue;
    const line = stripTrailingCr(lines[i] ?? '');
    const match = VERSION_HEADING_RE.exec(line);
    if (match === null) continue;
    const version = match[1] ?? match[2];
    if (version === undefined) continue;
    const rest = match[3] ?? '';
    const dateMatch = ISO_DATE_IN_HEADING_RE.exec(rest);
    const rawDate = dateMatch?.[1] ?? null;
    const date =
      rawDate !== null && z.iso.date().safeParse(rawDate).success ? rawDate : null;
    headings.push({ index: i, line: i + 1, version, date });
  }
  return headings;
}

export function parseSubsectionsAndItems(
  sectionLines: readonly string[],
  strippedLines: readonly string[],
  sectionProse: readonly boolean[],
  lineOffset: number,
): {
  preambleLines: readonly { line: number; text: string; prose: boolean }[];
  sections: ScannedSubsection[];
  emptySubsectionHeadingLines: number[];
  emptyAreaHeadingLines: number[];
} {
  const preambleLines: { line: number; text: string; prose: boolean }[] = [];
  const rawSections: {
    heading: string;
    line: number;
    bodyLines: string[];
    items: ScannedBulletItem[];
  }[] = [];
  const emptySubsectionHeadingLines: number[] = [];
  const emptyAreaHeadingLines: number[] = [];
  let current: {
    heading: string;
    line: number;
    bodyLines: string[];
    items: ScannedBulletItem[];
  } | null = null;
  let activeBullet: { line: number; lines: string[] } | null = null;

  const flushBullet = () => {
    if (current !== null && activeBullet !== null) {
      current.items.push({
        line: activeBullet.line,
        text: activeBullet.lines.join('\n').trim(),
      });
    }
    activeBullet = null;
  };

  for (let i = 0; i < sectionLines.length; i += 1) {
    const fileLine = lineOffset + i + 1;
    const raw = stripTrailingCr(sectionLines[i] ?? '');
    const stripped = strippedLines[i] ?? '';
    const isProse = sectionProse[i] === true;
    if (isProse) {
      const subMatch = SUBSECTION_HEADING_RE.exec(stripped);
      if (subMatch !== null) {
        flushBullet();
        const headingText = (subMatch[1] ?? '').trim();
        if (headingText.length === 0) emptySubsectionHeadingLines.push(fileLine);
        else {
          current = { heading: headingText, line: fileLine, bodyLines: [], items: [] };
          rawSections.push(current);
        }
        continue;
      }
      const areaMatch = AREA_HEADING_RE.exec(stripped);
      if (areaMatch !== null) {
        flushBullet();
        if ((areaMatch[1] ?? '').trim().length === 0)
          emptyAreaHeadingLines.push(fileLine);
        if (current !== null) current.bodyLines.push(raw);
        else preambleLines.push({ line: fileLine, text: stripped, prose: true });
        continue;
      }
    }
    if (current === null) {
      preambleLines.push({ line: fileLine, text: stripped, prose: isProse });
      continue;
    }
    current.bodyLines.push(raw);
    if (isProse) {
      const topBullet = TOP_BULLET_RE.exec(stripped);
      if (topBullet !== null) {
        flushBullet();
        activeBullet = { line: fileLine, lines: [topBullet[1] ?? ''] };
        continue;
      }
      if (activeBullet !== null) {
        if (stripped.trim() === '' || /^[ \t]+\S/.test(stripped))
          activeBullet.lines.push(raw);
        else flushBullet();
      }
    } else if (activeBullet !== null) {
      activeBullet.lines.push(raw);
    }
  }
  flushBullet();

  return {
    preambleLines,
    sections: rawSections.map((sec) => ({
      heading: sec.heading,
      line: sec.line,
      body: sec.bodyLines.join('\n').trim(),
      items: sec.items,
    })),
    emptySubsectionHeadingLines,
    emptyAreaHeadingLines,
  };
}

export function hasSubstantiveContent(
  sectionBody: string,
  sectionProse: readonly boolean[],
  openedInfo: readonly (string | null)[],
): boolean {
  const lines = sectionBody.split('\n');
  let insideReleaseTasks = false;
  const meaningful: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (sectionProse[i] === false) {
      if (openedInfo[i] === 'release-tasks') {
        insideReleaseTasks = true;
        continue;
      }
      if (insideReleaseTasks) continue;
      if ((lines[i] ?? '').trim() !== '') meaningful.push((lines[i] ?? '').trim());
      continue;
    }
    insideReleaseTasks = false;
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed !== '') meaningful.push(trimmed);
  }
  if (meaningful.length === 0) return false;
  return !PLACEHOLDER_ONLY_RE.test(meaningful.join('\n').replace(/^[-*][ \t]*/, ''));
}

export function subsectionHasContent(body: string): boolean {
  const lines = body.split('\n');
  const fences = scanChangelogFences(lines);
  const { stripped } = stripHtmlComments(lines, fences.prose);
  for (let i = 0; i < stripped.length; i += 1) {
    const line = (stripped[i] ?? '').trim();
    if (line === '') continue;
    if (fences.prose[i] === true && AREA_HEADING_RE.test(line)) continue;
    return true;
  }
  return false;
}

/** Locate the unique target `## <version>` heading or report a structural error finding. */
export function locateTargetChangelogSection(
  markdown: string,
  version: string,
  findings: {
    severity: 'error' | 'warning';
    code: string;
    line?: number;
    message: string;
  }[],
): {
  allLines: string[];
  prose: boolean[];
  openedInfo: (string | null)[];
  headings: TopLevelHeading[];
  target: TopLevelHeading;
  targetHeadingIdx: number;
  sectionStart: number;
  sectionEnd: number;
} | null {
  const allLines = markdown.split('\n');
  const docFences = scanChangelogFences(allLines);
  if (docFences.unclosed) {
    findings.push({
      severity: 'error',
      code: 'unclosed-code-fence',
      ...(docFences.unclosedLine === null ? {} : { line: docFences.unclosedLine }),
      message: `unclosed fenced code block opened at line ${docFences.unclosedLine ?? 1}`,
    });
    return null;
  }
  const headings = scanTopLevelHeadings(allLines, docFences.prose);
  const matches = headings.filter((entry) => entry.version === version);
  if (matches.length === 0) {
    findings.push({
      severity: 'error',
      code: 'missing-version-section',
      message: `changelog has no "## ${version}" section`,
    });
    return null;
  }
  if (matches.length > 1) {
    findings.push({
      severity: 'error',
      code: 'duplicate-version-section',
      line: matches[1]?.line,
      message: `version ${version} is declared multiple times (lines ${matches.map((entry) => entry.line).join(', ')})`,
    });
    return null;
  }
  const target = matches[0];
  if (target === undefined) return null;
  const targetHeadingIdx = headings.indexOf(target);
  const nextHeading = headings[targetHeadingIdx + 1];
  return {
    allLines,
    prose: docFences.prose,
    openedInfo: docFences.openedInfo,
    headings,
    target,
    targetHeadingIdx,
    sectionStart: target.index + 1,
    sectionEnd: nextHeading === undefined ? allLines.length : nextHeading.index,
  };
}

/** Resolve the previous semantic version from explicit input or subsequent changelog headings. */
export function resolvePreviousChangelogVersion(input: {
  explicitPreviousVersion: string | null | undefined;
  version: string;
  headings: readonly { version: string }[];
  targetHeadingIdx: number;
}): string | null {
  if (input.explicitPreviousVersion !== undefined) return input.explicitPreviousVersion;
  for (let idx = input.targetHeadingIdx + 1; idx < input.headings.length; idx += 1) {
    const candidate = input.headings[idx]?.version;
    if (
      candidate !== undefined &&
      candidate !== input.version &&
      SemanticVersionSchema.safeParse(candidate).success
    ) {
      return candidate;
    }
  }
  return null;
}
