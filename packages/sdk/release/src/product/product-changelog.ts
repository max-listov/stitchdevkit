import {
  CHANGELOG_SUMMARY_MAX_CHARS,
  splitLeadingChangelogSummary,
} from '../release/changelog-summary.ts';
import {
  describesRelease,
  headingNames,
  lineEndingOf,
  SYNTHETIC_COMPONENTS_ONLY,
  scanTopLevelSections,
  splitCategoryParts,
  splitComponentParts,
  toLineEnding,
  UNRELEASED,
} from './product-changelog-scan.ts';

/** How many lines of the superseded version's notes a refusal quotes after its first line. */
const QUOTED_NOTES_MAX_LINES = 30;

function dateOf(version: string): string {
  return version.split('.').slice(0, 3).join('-');
}

/**
 * The notes a changelog holds for one version: exactly one section, with more in it than a
 * placeholder. One judgement for the committed candidate the node reads, for the tree
 * `release:check` reads and for the section naming writes.
 */
export function productReleaseNotes(changelog: string, version: string): string {
  const matching = scanTopLevelSections(changelog).sections.filter((section) =>
    headingNames(section.header, version),
  );
  if (matching.length !== 1)
    throw new Error(`product-notes-missing-or-ambiguous: ${version}`);
  const notes = matching[0]?.body.replaceAll('\r\n', '\n').trim() ?? '';
  if (!describesRelease(notes))
    throw new Error(
      `product-notes-must-describe-the-release: ${version}: "## ${version}" holds only a placeholder; describe what the release changes under it`,
    );
  return notes;
}

/** Where `## Unreleased` is: its heading, and its body up to the next `## ` section. */
function unreleasedSection(changelog: string) {
  const section = scanTopLevelSections(changelog).sections.find((entry) =>
    UNRELEASED.test(entry.headingLine),
  );
  if (!section) return null;
  return {
    heading: section.headingLine,
    at: section.headingStart,
    start: section.headingEnd,
    end: section.end,
    body: changelog.slice(section.headingEnd, section.end),
  };
}

/** The section of `version` in a changelog: its line numbers (1-based) and its notes, if any. */
export function changelogSectionOf(
  changelog: string,
  version: string,
): { firstLine: number; lastLine: number; notes: string } | null {
  const section = scanTopLevelSections(changelog).sections.find((entry) =>
    headingNames(entry.header, version),
  );
  if (!section || section.lastNonEmptyLine === section.firstLine) return null;
  return {
    firstLine: section.firstLine,
    lastLine: section.lastNonEmptyLine,
    notes: section.body.replaceAll('\r\n', '\n').trim(),
  };
}

/**
 * Merge two section preambles without concatenating two consecutive leading summary paragraphs.
 * Prefers the newer `## Unreleased` summary when both exist, preserves a summary-only superseded
 * release as a bullet when neither side uses `###` headings, and deduplicates matching Keep a
 * Changelog category headings (`### Added`, `### Fixed`, ...).
 */
function mergeSectionPreambles(input: {
  targetPreamble: string;
  existingPreamble: string;
  targetComponentCount: number;
  existingComponentCount: number;
}): string {
  const target = splitLeadingChangelogSummary(input.targetPreamble);
  const existing = splitLeadingChangelogSummary(input.existingPreamble);

  const chosenSummary = existing.summaryRaw ?? target.summaryRaw;
  const leadingComments = [...target.leadingComments, ...existing.leadingComments];
  const leadingTasks = [...target.leadingReleaseTasks, ...existing.leadingReleaseTasks];

  let targetRest = target.rest;
  const existingRest = existing.rest;
  const existingCategories = splitCategoryParts(existingRest);
  const targetRestSplit =
    targetRest === '' ? null : splitLeadingChangelogSummary(targetRest);
  const targetHasOnlySummary =
    targetRestSplit === null ||
    (targetRestSplit.summary === null && targetRestSplit.rest === '');
  if (
    target.summary !== null &&
    existing.summary !== null &&
    target.summary !== existing.summary &&
    targetHasOnlySummary &&
    input.targetComponentCount === 0 &&
    existingCategories.parts.length === 0
  ) {
    targetRest = targetRest
      ? `- ${target.summary}\n\n${targetRest}`
      : `- ${target.summary}`;
  }

  /* If `## Unreleased` already carries a second leading prose paragraph, keep its rest first so
   * `targetRest` bullets cannot hide it from preflight validation. */
  const orderedRests = existing.hasExtraLeadingParagraph
    ? [existingRest, targetRest].filter(Boolean)
    : [targetRest, existingRest].filter(Boolean);

  const mergedRestBlocks: string[] = [];
  if (orderedRests.length > 0) {
    const splitRests = orderedRests.map((block) => splitCategoryParts(block));
    if (splitRests.some((entry) => entry.parts.length > 0)) {
      const mergedCategories = new Map<
        string,
        { headingLine: string; bodies: string[] }
      >();
      for (const entry of splitRests) {
        const pre = entry.preamble.trim();
        if (pre) mergedRestBlocks.push(pre);
        for (const part of entry.parts) {
          const trimmed = part.body.trim();
          const bucket = mergedCategories.get(part.key);
          if (bucket) {
            if (trimmed) bucket.bodies.push(trimmed);
          } else {
            mergedCategories.set(part.key, {
              headingLine: part.headingLine,
              bodies: trimmed ? [trimmed] : [],
            });
          }
        }
      }
      for (const category of mergedCategories.values()) {
        const body = category.bodies.join('\n\n');
        mergedRestBlocks.push(
          body ? `${category.headingLine}\n\n${body}` : category.headingLine,
        );
      }
    } else {
      mergedRestBlocks.push(...orderedRests);
    }
  }

  return [
    ...leadingComments,
    ...leadingTasks,
    ...(chosenSummary !== null ? [chosenSummary] : []),
    ...mergedRestBlocks,
  ].join('\n\n');
}

/**
 * Return the notes of a proven-unserved `version` section back under `## Unreleased`, removing
 * `## <version>`. Returns `null` when the changelog has an unclosed code fence, or when the
 * section is absent, ambiguous, a placeholder, a synthetic recomposition stub, or would leave
 * more than one `release-tasks` block in `## Unreleased`.
 */
export function returnVersionNotesToUnreleased(
  changelog: string,
  version: string,
): string | null {
  const { sections, unclosedFence } = scanTopLevelSections(changelog);
  if (unclosedFence) return null;
  const matching = sections.filter((section) => headingNames(section.header, version));
  if (matching.length !== 1) return null;
  const target = matching[0];
  if (!target) return null;
  const targetBodyLf = target.body.replaceAll('\r\n', '\n').trim();
  if (!describesRelease(targetBodyLf) || SYNTHETIC_COMPONENTS_ONLY.test(targetBodyLf))
    return null;
  const unreleasedMatches = sections.filter((section) =>
    UNRELEASED.test(section.headingLine),
  );
  if (unreleasedMatches.length > 1) return null;
  const unreleased = unreleasedMatches[0] ?? null;
  if ((unreleased?.releaseTasksCount ?? 0) + target.releaseTasksCount > 1) return null;

  const targetParts = splitComponentParts(target.body.replaceAll('\r\n', '\n'));
  const existingParts = unreleased
    ? splitComponentParts(unreleased.body.replaceAll('\r\n', '\n'))
    : { preamble: '', parts: [] };
  const mergedPreamble = mergeSectionPreambles({
    targetPreamble: targetParts.preamble.trim(),
    existingPreamble: existingParts.preamble.trim(),
    targetComponentCount: targetParts.parts.length,
    existingComponentCount: existingParts.parts.length,
  });
  const mergedParts = new Map<string, { headingLine: string; bodies: string[] }>();
  for (const part of [...targetParts.parts, ...existingParts.parts]) {
    const trimmed = part.body.trim();
    const entry = mergedParts.get(part.component);
    if (entry) {
      if (trimmed) entry.bodies.push(trimmed);
    } else {
      mergedParts.set(part.component, {
        headingLine: part.headingLine,
        bodies: trimmed ? [trimmed] : [],
      });
    }
  }
  const blocks: string[] = [];
  if (mergedPreamble) blocks.push(mergedPreamble);
  for (const entry of mergedParts.values()) {
    const body = entry.bodies.join('\n\n');
    blocks.push(body ? `${entry.headingLine}\n\n${body}` : entry.headingLine);
  }
  const mergedBodyLf = blocks.join('\n\n');
  if (!mergedBodyLf) return null;

  const eol = lineEndingOf(changelog);
  const endsWithNewline = changelog.endsWith('\n');
  const formattedBody = toLineEnding(mergedBodyLf, eol);

  const beforeTarget = changelog.slice(0, target.headingStart);
  const afterTarget = changelog.slice(target.end);
  const trimmedBeforeTarget = beforeTarget.replace(/(?:\r?\n)+$/, '');
  const withoutTarget =
    afterTarget.length > 0
      ? `${trimmedBeforeTarget}${trimmedBeforeTarget.length > 0 ? `${eol}${eol}` : ''}${afterTarget}`
      : `${trimmedBeforeTarget}${trimmedBeforeTarget.length > 0 && endsWithNewline ? eol : ''}`;

  const updatedSections = scanTopLevelSections(withoutTarget).sections;
  const updatedUnreleased = updatedSections.find((section) =>
    UNRELEASED.test(section.headingLine),
  );
  if (updatedUnreleased) {
    const before = withoutTarget.slice(0, updatedUnreleased.headingStart);
    const after = withoutTarget.slice(updatedUnreleased.end);
    const sectionText = `${updatedUnreleased.headingLine}${eol}${eol}${formattedBody}`;
    return after.length > 0
      ? `${before}${sectionText}${eol}${eol}${after}`
      : `${before}${sectionText}${endsWithNewline ? eol : ''}`;
  }

  const newSection = `## Unreleased${eol}${eol}${formattedBody}`;
  const firstSection = updatedSections[0];
  if (firstSection) {
    const before = withoutTarget.slice(0, firstSection.headingStart);
    const trimmedBefore = before.replace(/(?:\r?\n)+$/, '');
    const prefix = trimmedBefore.length > 0 ? `${trimmedBefore}${eol}${eol}` : '';
    return `${prefix}${newSection}${eol}${eol}${withoutTarget.slice(firstSection.headingStart)}`;
  }
  const trimmedDoc = withoutTarget.replace(/(?:\r?\n)+$/, '');
  const prefix = trimmedDoc.length > 0 ? `${trimmedDoc}${eol}${eol}` : '';
  return `${prefix}${newSection}${endsWithNewline ? eol : ''}`;
}

/** Whether `version` holds real, unambiguous notes that can be returned to `## Unreleased`. */
export function canCarryVersionNotes(changelog: string, version: string): boolean {
  return returnVersionNotesToUnreleased(changelog, version) !== null;
}

/** A whole version's notes were taken out of its section and put back under Unreleased. */
export function returnedVersionNotes(
  taggedChangelog: string,
  changelog: string,
  version: string,
): boolean {
  const notes = changelogSectionOf(taggedChangelog, version)?.notes;
  if (!notes || !describesRelease(notes)) return false;
  const block = `\n${notes}\n`;
  const occurrences = (section: string) => {
    const text = `\n${section.replaceAll('\r\n', '\n').trim()}\n`;
    let count = 0;
    let at = text.indexOf(block);
    while (at !== -1) {
      count++;
      at = text.indexOf(block, at + block.length - 1);
    }
    return count;
  };
  return (
    occurrences(changelogSectionOf(changelog, version)?.notes ?? '') === 0 &&
    occurrences(unreleasedSection(changelog)?.body ?? '') >
      occurrences(unreleasedSection(taggedChangelog)?.body ?? '')
  );
}

/**
 * What the target deployment's records proved about the superseded version when naming
 * inspected them without carrying its notes forward.
 */
export type SupersededDeploymentState =
  'verified' | 'running' | 'not-attempted' | 'unknown';

/** What naming knows about the version a new number replaces, for the words of a refusal. */
export interface SupersededVersion {
  version: string;
  tag: string;
  sha: string;
  /**
   * How the release this deployment serves relates to it: `contains` when the served commit is or
   * descends from `sha`, `lacks` when it does not, `none` when the deployment serves nothing,
   * `unknown` when this transport does not read the deployment or the served commit is not in
   * this repository.
   */
  serving:
    | { relation: 'contains' | 'lacks'; sha: string }
    | { relation: 'none' | 'unknown' };
  /**
   * What this deployment's node records showed for `sha` when naming inspected them to decide
   * automatic carry-forward. Absent when naming did not inspect.
   */
  deploymentState?: SupersededDeploymentState;
}

function deploymentStateSentence(
  version: string,
  state: SupersededDeploymentState | undefined,
): string {
  switch (state) {
    case 'verified':
      return ` ${version} was previously verified on this deployment (keep its notes).`;
    case 'running':
      return ` ${version} has an active release attempt on this deployment.`;
    case 'not-attempted':
      return ` This deployment has no failed release attempt for ${version}, so its notes were not carried automatically.`;
    case 'unknown':
      return ` Whether ${version} failed before serving on this deployment could not be proven, so its notes were not carried automatically.`;
    case undefined:
      return '';
  }
}

/**
 * The refusal of a version with no notes of its own.
 *
 * The first line is what the progress stream and the node's journal keep (at most
 * `RELEASE_PROGRESS_TEXT_MAX` characters): the code, the version, the superseded version with its
 * tag, that nothing was written and what to do. The second line says what the deployment serves,
 * which components lack notes and the commands after the edit; the lines after it quote the
 * superseded version's section, whose notes belong to this release when that version never served.
 * `by: 'check'` words it as `release:check`, which predicts the refusal and writes nothing either.
 */
export function releaseNotesMissing(input: {
  next: string;
  changelogFile: string;
  changelog: string;
  components?: readonly string[];
  superseded: SupersededVersion;
  by: 'naming' | 'check';
}): Error {
  const { next, superseded } = input;
  const { version } = superseded;
  const section = changelogSectionOf(input.changelog, version);
  const written =
    input.by === 'naming' ? 'nothing was written' : 'naming would refuse it';
  const advice =
    section === null ||
    superseded.serving.relation === 'contains' ||
    superseded.deploymentState === 'verified'
      ? 'Describe this release under "## Unreleased".'
      : superseded.deploymentState === 'running'
        ? 'Wait for that release to finish, or describe this release under "## Unreleased".'
        : `If ${version} never served, move its notes under "## Unreleased"; otherwise describe this release there.`;
  const first = `product-notes-missing-or-ambiguous: ${next} — "## Unreleased" has no notes for the delivery changed since ${version} (${superseded.tag} ${superseded.sha.slice(0, 12)}); ${written}. ${advice}`;
  const serving =
    superseded.serving.relation === 'contains'
      ? `This deployment serves ${superseded.serving.sha.slice(0, 12)}, which contains ${version}: keep its notes.`
      : superseded.serving.relation === 'lacks'
        ? `This deployment serves ${superseded.serving.sha.slice(0, 12)}, which does not contain ${version}.`
        : superseded.serving.relation === 'none'
          ? 'This deployment serves no release yet.'
          : `Whether a deployment serves ${version} was not read.`;
  const deployment = deploymentStateSentence(version, superseded.deploymentState);
  const lacking =
    input.components === undefined
      ? ''
      : input.components.length > 0
        ? ` Components without notes: ${input.components.join(', ')}.`
        : ' Check-only release notes belong in the shared preamble under "## Unreleased" (component-specific "### <component>" subsections are kept for deployable releases).';
  const then = `${serving}${deployment}${lacking} Then commit, run \`devkit-verify --gate .\` on that commit and deploy again.`;
  if (section === null) return new Error(`${first}\n${then}`);
  const quoted = section.notes.split('\n');
  const shown = quoted.slice(0, QUOTED_NOTES_MAX_LINES);
  const rest =
    quoted.length > shown.length
      ? [`… ${quoted.length - shown.length} more lines in ${input.changelogFile}`]
      : [];
  return new Error(
    [
      first,
      then,
      `Notes of ${version} (${input.changelogFile} lines ${section.firstLine}–${section.lastLine}):`,
      ...shown,
      ...rest,
    ].join('\n'),
  );
}

/** A section that only names the components a new composition of the same delivery publishes. */
function selectedComponentsSection(
  version: string,
  components: readonly string[],
): string {
  if (components.length === 0) {
    return `## ${version} — ${dateOf(version)}\n\nVerify check-only release (no deployable components selected).\n\n`;
  }
  const inline = `Publish selected components: ${components.join(', ')}.`;
  const body =
    inline.length <= CHANGELOG_SUMMARY_MAX_CHARS
      ? inline
      : `Publish ${components.length} selected components.\n\n${components.map((component) => `- ${component}`).join('\n')}`;
  return `## ${version} — ${dateOf(version)}\n\n${body}\n\n`;
}

/** Where a new version's section goes when no `## Unreleased` gives it a place: under the title. */
function underTitle(changelog: string, section: string): string {
  const title = /^# [^\n]*\n/m.exec(changelog);
  if (!title) return `${section}${changelog}`;
  const at = title.index + title[0].length;
  const rest = changelog.slice(at).replace(/^\n+/, '');
  return `${changelog.slice(0, at)}\n${section}${rest}`;
}

/** What `## Unreleased` gives a version delivering `components` (all of it without components). */
function unreleasedRelease(changelog: string, components?: readonly string[]) {
  const unreleased = unreleasedSection(changelog);
  if (!unreleased) return null;
  const { preamble, parts } = splitComponentParts(unreleased.body);
  const whole = !components || parts.length === 0;
  const delivers = (component: string) => components?.includes(component) ?? true;
  return {
    unreleased,
    released: whole
      ? unreleased.body
      : `${preamble}${parts
          .filter((part) => delivers(part.component))
          .map((part) => part.text)
          .join('')}`,
    kept: whole ? [] : parts.filter((part) => !delivers(part.component)),
  };
}

/**
 * Whether `## Unreleased` holds notes for a version delivering `components` that the node's
 * judgement accepts: what `release:check` asks of a tree whose version is already named.
 */
export function hasUnreleasedNotes(
  changelog: string,
  components?: readonly string[],
): boolean {
  const release = unreleasedRelease(changelog, components);
  return release !== null && describesRelease(release.released.trim());
}

/**
 * The changelog with the section of the next version.
 *
 * The notes are the ones a person wrote under `## Unreleased`: its shared text and the
 * `### <component>` parts of the components this version delivers (without parts, the whole
 * section). Parts of components it does not deliver stay under `## Unreleased`.
 *
 * Notes are required (`notesRequired`) when the delivery changed, or when the release names no
 * components: a version whose own notes are absent, or are no more than a placeholder by the
 * node's judgement, has no section: the answer is `null`, and the caller refuses. Only a new
 * composition of an unchanged delivery may go without them; its section then names the
 * components it publishes, where the version's section would go.
 */
export function nextVersionNotes(
  changelog: string,
  next: string,
  options: {
    components?: readonly string[];
    notesRequired: boolean;
  },
): string | null {
  const { components } = options;
  const eol = lineEndingOf(changelog);
  const release = unreleasedRelease(changelog, components);
  if (release === null || !describesRelease(release.released.trim())) {
    if (options.notesRequired || !components) return null;
    const section = toLineEnding(selectedComponentsSection(next, components), eol);
    if (release === null) return underTitle(changelog, section);
    const at = release.unreleased.end;
    return `${changelog.slice(0, at).replace(/(?:\r?\n)*$/, `${eol}${eol}`)}${section}${changelog.slice(at)}`;
  }
  const { unreleased, released, kept } = release;
  const after = changelog.slice(unreleased.end);
  const keptUnreleased =
    kept.length > 0
      ? `${unreleased.heading}${eol}${eol}${kept
          .map((part) => part.text)
          .join('')
          .replace(/(?:\r?\n)*$/, `${eol}${eol}`)}`
      : '';
  const normalizedReleased =
    after.length > 0
      ? released.replace(/(?:\r?\n)*$/, `${eol}${eol}`)
      : released.replace(/(?:\r?\n)*$/, changelog.endsWith('\n') ? eol : '');
  const written = `${changelog.slice(0, unreleased.at)}${keptUnreleased}## ${next} — ${dateOf(next)}${normalizedReleased}${after}`;
  productReleaseNotes(written, next);
  return written;
}
