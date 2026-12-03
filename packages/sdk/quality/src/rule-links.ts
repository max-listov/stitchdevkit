import path from 'node:path';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { readTextOrNull, statOrNull } from '../../src/fs-presence.ts';
import { proseMask } from '../../src/markdown-fence.ts';
import type { RuleFilesDeclaration } from './rule-files-declaration.ts';

interface RuleLinkFinding {
  file: string;
  line: number;
  link: string;
  reason: 'rule-link-missing' | 'rule-file-missing';
}

const QUOTED = /`([^`\n]+)`/g;

/** Strips trailing `#anchor` and `:line[-line]` suffixes from a quoted path span. */
export function stripPathLocator(span: string): string {
  return span.replace(/#.*$/, '').replace(/(?::\d+(?:-\d+)?)+$/, '');
}

/**
 * The path a quoted span names, or null when it is not a path under a declared root: a template
 * (`*`, `<…>`, `{…}`), anything with a space, or a span that does not start at a root. A trailing
 * `:line`, `:line-line` or `#anchor` is the place inside the file, not part of its path.
 */
export function quotedPath(span: string, linkRoots: readonly string[]): string | null {
  if (/[\s*<>{}$]/.test(span)) return null;
  const roots = linkRoots.map((root) => root.replace(/\/+$/, ''));
  if (!roots.some((root) => span === root || span.startsWith(`${root}/`))) return null;
  return stripPathLocator(span);
}

export async function inspectRuleLinks(input: {
  root: string;
  declaration: RuleFilesDeclaration;
}): Promise<RuleLinkFinding[]> {
  const findings: RuleLinkFinding[] = [];
  for (const file of input.declaration.files) {
    const text = await readTextOrNull(path.join(input.root, file));
    if (text === null) {
      findings.push({ file, line: 0, link: file, reason: 'rule-file-missing' });
      continue;
    }
    const lines = text.split('\n');
    const split = splitFrontmatter(text);
    const bodyStart = split.status === 'present' ? split.end + 1 : 0;
    const mask = proseMask(lines.slice(bodyStart));
    for (const [index, line] of lines.entries()) {
      if (index >= bodyStart && !mask[index - bodyStart]) continue;
      for (const match of line.matchAll(QUOTED)) {
        const link = quotedPath(match[1] ?? '', input.declaration.linkRoots);
        if (link === null) continue;
        if ((await statOrNull(path.join(input.root, link))) === null)
          findings.push({ file, line: index + 1, link, reason: 'rule-link-missing' });
      }
    }
  }
  return findings;
}

export function describeRuleLinks(findings: readonly RuleLinkFinding[]): string {
  if (findings.length === 0)
    return '✅ rule links: every quoted path under a declared root exists';
  return findings
    .map((finding) =>
      finding.reason === 'rule-file-missing'
        ? `✗ ${finding.file} rule-file-missing: the declared rule file does not exist`
        : `✗ ${finding.file}:${finding.line} rule-link-missing: ${finding.link} does not exist`,
    )
    .join('\n');
}
