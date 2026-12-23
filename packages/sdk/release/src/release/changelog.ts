import { ChangelogReadError } from '../changelog/changelog-error.ts';
import { readReleaseTasks } from '../changelog/changelog-release-tasks.ts';
import type { ChangelogIssue, ChangelogSection } from './changelog-contract.ts';
import { ChangelogSectionSchema } from './changelog-contract.ts';
import { extractChangelogSummary } from './changelog-summary.ts';

/** The largest changelog a reader takes from the disk: a project of many years keeps its history. */
export const CHANGELOG_MAX_BYTES = 64 * 1024 * 1024;

type Section = { value: ChangelogSection; lines: string[] };
type Fence = { marker: string; openingLine: number; metadata: string[] | null };

/** Reads source notes, not publication receipts. The caller supplies exact source bytes. */
export function readChangelogSections(markdown: string): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  const versions = new Set<string>();
  let current: Section | undefined;
  let fence: Fence | undefined;
  const refuse = (
    reason: ChangelogIssue['reason'],
    line: number,
    message: string,
    version = current?.value.version ?? null,
  ): never => {
    throw new ChangelogReadError([
      {
        reason,
        version,
        line,
        column: 1,
        field: '',
        message,
      },
    ]);
  };
  const finish = () => {
    if (current) {
      const notes = current.lines.join('\n').trim();
      sections.push({
        ...current.value,
        notes,
        summary: extractChangelogSummary(notes),
      });
    }
  };

  for (const [index, line] of markdown.replace(/\r\n?/g, '\n').split('\n').entries()) {
    const number = index + 1;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        marker?.[1] &&
        marker[1][0] === fence.marker[0] &&
        marker[1].length >= fence.marker.length &&
        !marker[2]?.trim()
      ) {
        if (fence.metadata && current)
          current.value.releaseTasks = readReleaseTasks(
            fence.metadata.join('\n'),
            current.value.version,
            fence.openingLine,
          );
        else current?.lines.push(line);
        fence = undefined;
      } else if (fence.metadata) fence.metadata.push(line);
      else current?.lines.push(line);
      continue;
    }
    if (marker?.[1]) {
      const metadata = marker[2]?.trim() === 'release-tasks';
      if (metadata && !current)
        refuse('release-tasks-without-heading', number, 'Expected a release heading');
      if (metadata && current?.value.releaseTasks !== undefined)
        refuse('duplicate-release-tasks', number, 'One declaration per release');
      fence = { marker: marker[1], openingLine: number, metadata: metadata ? [] : null };
      if (!metadata) current?.lines.push(line);
      continue;
    }
    const heading =
      /^##[\t ]+(?:\[([^\]\s]+)\]|([^\s[\]]+))(?:[\t ]+(?:—|-)[\t ]+(\d{4}-\d{2}-\d{2}))?[\t ]*$/.exec(
        line,
      );
    if (heading) {
      const rawVersion = heading[1] ?? heading[2];
      if (!rawVersion) continue;
      const version = /^unreleased$/i.test(rawVersion) ? 'Unreleased' : rawVersion;
      if (versions.has(version))
        refuse(
          'duplicate-version',
          number,
          `Version ${version} is already declared`,
          version,
        );
      finish();
      const parsed = ChangelogSectionSchema.safeParse({
        version,
        date: heading[3] ?? null,
        notes: '',
      });
      if (!parsed.success)
        return refuse(
          'invalid-heading',
          number,
          'Expected a release version and valid ISO date',
          version,
        );
      versions.add(version);
      current = { value: parsed.data, lines: [] };
    } else if (/^##[\t ]+(?:\[|\d|unreleased\b)/i.test(line))
      refuse(
        'invalid-heading',
        number,
        'Expected ## VERSION — DATE or ## [VERSION] - DATE',
      );
    else current?.lines.push(line);
  }
  if (fence) refuse('unclosed-fence', fence.openingLine, 'Code fence is not closed');
  finish();
  return sections;
}
