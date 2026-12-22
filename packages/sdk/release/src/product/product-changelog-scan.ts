import { scanMarkdownFences } from '../../../src/markdown-fence.ts';

export const UNRELEASED = /^## +\[?Unreleased\]?[^\n]*$/i;
export const SYNTHETIC_COMPONENTS_ONLY =
  /^(?:Publish (?:selected components:[^\n]*|\d+ selected components\.(?:\n\n(?:- [^\n]+(?:\n|$))+)?)|Verify check-only release \(no deployable components selected\)\.)$/;
const COMPONENT_HEADING = /^### +(\S+)[^\n]*$/;
const CHANGELOG_CATEGORY_HEADING =
  /^### +(?:(?:⚠\uFE0F?\s*)?Breaking changes|Security|Highlights|Added|Changed|Deprecated|Removed|Fixed)\s*$/iu;

interface ScannedLine {
  text: string;
  start: number;
  end: number;
  nextStart: number;
  lineNumber: number;
}

interface ScannedSection {
  headingLine: string;
  header: string;
  firstLine: number;
  lastNonEmptyLine: number;
  headingStart: number;
  headingEnd: number;
  bodyStart: number;
  end: number;
  body: string;
  releaseTasksCount: number;
}

interface TopLevelSectionScan {
  sections: ScannedSection[];
  unclosedFence: boolean;
}

function scanLines(text: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let offset = 0;
  let lineNumber = 1;
  while (offset <= text.length) {
    const nl = text.indexOf('\n', offset);
    if (nl === -1) {
      const end =
        text.length > offset && text[text.length - 1] === '\r'
          ? text.length - 1
          : text.length;
      lines.push({
        text: text.slice(offset, end),
        start: offset,
        end,
        nextStart: text.length,
        lineNumber,
      });
      break;
    }
    const end = nl > offset && text[nl - 1] === '\r' ? nl - 1 : nl;
    lines.push({
      text: text.slice(offset, end),
      start: offset,
      end,
      nextStart: nl + 1,
      lineNumber,
    });
    offset = nl + 1;
    lineNumber += 1;
    if (offset === text.length) break;
  }
  return lines;
}

/** CommonMark fence-aware, CRLF-safe scanner of top-level `## ` changelog sections. */
export function scanTopLevelSections(changelog: string): TopLevelSectionScan {
  const lines = scanLines(changelog);
  const fences = scanMarkdownFences(lines.map((line) => line.text));
  const sections: ScannedSection[] = [];
  let current: ScannedSection | null = null;
  for (const [index, line] of lines.entries()) {
    const isProse = fences.prose[index] === true;
    if (isProse && line.text.startsWith('## ')) {
      if (current) {
        current.end = line.start;
        current.body = changelog.slice(current.bodyStart, line.start);
        sections.push(current);
      }
      current = {
        headingLine: line.text,
        header: line.text.slice(3),
        firstLine: line.lineNumber,
        lastNonEmptyLine: line.lineNumber,
        headingStart: line.start,
        headingEnd: line.end,
        bodyStart: line.nextStart,
        end: changelog.length,
        body: '',
        releaseTasksCount: 0,
      };
      continue;
    }
    if (!current) continue;
    if (fences.openedInfo[index] === 'release-tasks') current.releaseTasksCount += 1;
    if (line.text.trim() !== '') current.lastNonEmptyLine = line.lineNumber;
  }
  if (current) {
    current.end = changelog.length;
    current.body = changelog.slice(current.bodyStart, changelog.length);
    sections.push(current);
  }
  return { sections, unclosedFence: fences.unclosed };
}

/** The text of a section body, split into its preamble and fence-aware `### <component>` parts. */
export function splitComponentParts(body: string) {
  const lines = scanLines(body);
  const fences = scanMarkdownFences(lines.map((line) => line.text));
  const headings: {
    component: string;
    headingLine: string;
    start: number;
    bodyStart: number;
  }[] = [];
  for (const [index, line] of lines.entries()) {
    if (fences.prose[index] !== true) continue;
    if (CHANGELOG_CATEGORY_HEADING.test(line.text)) continue;
    const match = COMPONENT_HEADING.exec(line.text);
    const component = match?.[1];
    if (component === undefined) continue;
    headings.push({
      component,
      headingLine: line.text,
      start: line.start,
      bodyStart: line.nextStart,
    });
  }
  const preamble = body.slice(0, headings[0]?.start ?? body.length);
  const parts = headings.map((heading, index) => {
    const end = headings[index + 1]?.start ?? body.length;
    return {
      component: heading.component,
      headingLine: heading.headingLine,
      body: body.slice(heading.bodyStart, end),
      text: body.slice(heading.start, end),
    };
  });
  return { preamble, parts };
}

/** Split a section preamble into text before Keep a Changelog `### <Category>` headings and the category parts. */
export function splitCategoryParts(body: string) {
  const lines = scanLines(body);
  const fences = scanMarkdownFences(lines.map((line) => line.text));
  const headings: {
    key: string;
    headingLine: string;
    start: number;
    bodyStart: number;
  }[] = [];
  for (const [index, line] of lines.entries()) {
    if (fences.prose[index] !== true) continue;
    if (!CHANGELOG_CATEGORY_HEADING.test(line.text)) continue;
    headings.push({
      key: line.text
        .trim()
        .replace(/\uFE0F/gu, '')
        .replace(/\s+/gu, ' ')
        .toLowerCase(),
      headingLine: line.text,
      start: line.start,
      bodyStart: line.nextStart,
    });
  }
  const preamble = body.slice(0, headings[0]?.start ?? body.length);
  const parts = headings.map((heading, index) => {
    const end = headings[index + 1]?.start ?? body.length;
    return {
      key: heading.key,
      headingLine: heading.headingLine,
      body: body.slice(heading.bodyStart, end),
    };
  });
  return { preamble, parts };
}

export function lineEndingOf(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function toLineEnding(text: string, eol: '\r\n' | '\n'): string {
  const lf = text.replaceAll('\r\n', '\n');
  return eol === '\r\n' ? lf.replaceAll('\n', '\r\n') : lf;
}

/** Whether a `## ` heading's text (after the hashes) names `version`. */
export function headingNames(header: string, version: string): boolean {
  const trimmed = header.replace(/\r$/, '');
  return (
    trimmed === version ||
    trimmed.startsWith(`${version} `) ||
    trimmed.startsWith(`[${version}]`)
  );
}

/** Whether text written for a version says more than a placeholder does. */
export function describesRelease(notes: string): boolean {
  return !(
    notes.length < 10 ||
    /^(?:todo|tbd|pending|coming soon|\.\.\.)[.!\s]*$/i.test(
      notes.replace(/^[-*]\s*/, ''),
    )
  );
}
