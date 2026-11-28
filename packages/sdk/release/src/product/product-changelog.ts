const UNRELEASED = /^## +\[?Unreleased\]?[^\n]*$/im;

/** How many lines of the superseded version's notes a refusal quotes after its first line. */
const QUOTED_NOTES_MAX_LINES = 30;

function dateOf(version: string): string {
  return version.split('.').slice(0, 3).join('-');
}

/** Whether a `## ` heading's text (after the hashes) names `version`. */
function headingNames(header: string, version: string): boolean {
  return (
    header === version ||
    header.startsWith(`${version} `) ||
    header.startsWith(`[${version}]`)
  );
}

/** Whether text written for a version says more than a placeholder does. */
function describesRelease(notes: string): boolean {
  return !(
    notes.length < 10 ||
    /^(?:todo|tbd|pending|coming soon|\.\.\.)[.!\s]*$/i.test(
      notes.replace(/^[-*]\s*/, ''),
    )
  );
}

/**
 * The notes a changelog holds for one version: exactly one section, with more in it than a
 * placeholder. One judgement for the committed candidate the node reads, for the tree
 * `release:check` reads and for the section naming writes.
 */
export function productReleaseNotes(changelog: string, version: string): string {
  const sections = changelog.split(/^## /m).slice(1);
  const matching = sections.filter((section) =>
    headingNames(section.split('\n')[0] ?? '', version),
  );
  if (matching.length !== 1)
    throw new Error(`product-notes-missing-or-ambiguous: ${version}`);
  const notes = matching[0]?.split('\n').slice(1).join('\n').trim() ?? '';
  if (!describesRelease(notes))
    throw new Error('product-notes-must-describe-the-release');
  return notes;
}

/** Where `## Unreleased` is: its heading, and its body up to the next `## ` section. */
function unreleasedSection(changelog: string) {
  const match = UNRELEASED.exec(changelog);
  if (!match) return null;
  const start = match.index + match[0].length;
  const nextSection = /^## /m.exec(changelog.slice(start));
  const end = nextSection ? start + nextSection.index : changelog.length;
  return {
    heading: match[0],
    at: match.index,
    start,
    end,
    body: changelog.slice(start, end),
  };
}

/** The text of `## Unreleased`, split into its preamble and its `### <component>` parts. */
function unreleasedParts(body: string) {
  const parts: { component: string; text: string }[] = [];
  const headings = [...body.matchAll(/^### +(\S+)[^\n]*$/gm)];
  const preamble = body.slice(0, headings[0]?.index ?? body.length);
  for (const [index, heading] of headings.entries()) {
    const component = heading[1];
    if (component === undefined) continue;
    const end = headings[index + 1]?.index ?? body.length;
    parts.push({ component, text: body.slice(heading.index, end) });
  }
  return { preamble, parts };
}

/** The section of `version` in a changelog: its line numbers (1-based) and its notes, if any. */
export function changelogSectionOf(
  changelog: string,
  version: string,
): { firstLine: number; lastLine: number; notes: string } | null {
  const lines = changelog.split('\n').map((line) => line.replace(/\r$/, ''));
  const first = lines.findIndex(
    (line) => line.startsWith('## ') && headingNames(line.slice(3), version),
  );
  if (first === -1) return null;
  const following = lines.findIndex(
    (line, index) => index > first && line.startsWith('## '),
  );
  const after = following === -1 ? lines.length : following;
  let last = after - 1;
  while (last > first && (lines[last] ?? '').trim() === '') last -= 1;
  if (last === first) return null;
  return {
    firstLine: first + 1,
    lastLine: last + 1,
    notes: lines
      .slice(first + 1, last + 1)
      .join('\n')
      .trim(),
  };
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
    section === null || superseded.serving.relation === 'contains'
      ? 'Describe this release under "## Unreleased".'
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
  const lacking = input.components
    ? ` Components without notes: ${input.components.join(', ')}.`
    : '';
  const then = `${serving}${lacking} Then commit, run \`devkit-verify --gate .\` on that commit and deploy again.`;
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
  return `## ${version} — ${dateOf(version)}\n\nPublish selected components: ${components.join(', ')}.\n\n`;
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
  const { preamble, parts } = unreleasedParts(unreleased.body);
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
  const release = unreleasedRelease(changelog, components);
  if (release === null || !describesRelease(release.released.trim())) {
    if (options.notesRequired || !components) return null;
    const section = selectedComponentsSection(next, components);
    if (release === null) return underTitle(changelog, section);
    const at = release.unreleased.end;
    return `${changelog.slice(0, at).replace(/\n*$/, '\n\n')}${section}${changelog.slice(at)}`;
  }
  const { unreleased, released, kept } = release;
  const keptUnreleased =
    kept.length > 0
      ? `${unreleased.heading}\n\n${kept.map((part) => part.text).join('')}`
      : '';
  const written = `${changelog.slice(0, unreleased.at)}${keptUnreleased}## ${next} — ${dateOf(next)}${released}${changelog.slice(unreleased.end)}`;
  productReleaseNotes(written, next);
  return written;
}
