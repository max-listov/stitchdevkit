import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { z } from 'zod';
import { momentRange } from '../../../quality/src/document-time.ts';
import type { MachineProject } from '../../../quality/src/project/schema.ts';
import { createTaskCardReader } from '../../../quality/src/task-card-reader.ts';
import { readBoundedRegularFileOrNull } from '../../../src/bounded-file.ts';
import { readdirOrEmpty, statOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { CHANGELOG_MAX_BYTES, readChangelogSections } from '../release/changelog.ts';
import type { ChangelogSection } from '../release/changelog-contract.ts';
import { PROJECTS_READ_AT_ONCE, projectsOfHistory } from './machine-projects.ts';
import { readNodeReleases, releaseHistoryRoot } from './read.ts';
import { countCommits, listCommits, readGit } from './repository-objects.ts';
import type { UpcomingRelease, UpcomingReleases } from './upcoming-contract.ts';

const COMMITS_TOLD = 50;
const TASKS_TOLD = 100;
const MANIFEST_MAX_BYTES = 1024 * 1024;
const CHANGELOG = 'CHANGELOG.md';

const UnitsSchema = z.object({
  releaseUnits: z.array(
    z.object({
      id: z.string().min(1),
      tagPrefix: z.string().min(1),
      changelog: z.string().min(1),
      shippingPaths: z.array(z.string().min(1)),
    }),
  ),
});
type Part = UpcomingRelease['parts'][number];
type Released = Part['released'];

/** What comes out together: units with one changelog and one tag are one release. */
interface ReleasedTogether {
  readonly units: string[];
  readonly tagPrefix: string | null;
  readonly changelog: string;
  /** What ships; empty when the whole repository does. */
  readonly paths: string[];
}

async function releasedTogether(directory: string): Promise<ReleasedTogether[]> {
  const manifest = await readBoundedRegularFileOrNull(
    path.join(directory, 'package.json'),
    MANIFEST_MAX_BYTES,
  );
  const declared = UnitsSchema.safeParse(
    manifest === null ? null : parseJsonOrNull(manifest),
  );
  const together = new Map<string, ReleasedTogether>();
  for (const { id, tagPrefix, changelog, shippingPaths } of declared.data?.releaseUnits ??
    []) {
    const key = `${tagPrefix} ${changelog}`;
    const known = together.get(key);
    if (known === undefined)
      together.set(key, { units: [id], tagPrefix, changelog, paths: [...shippingPaths] });
    else {
      known.units.push(id);
      known.paths.push(...shippingPaths);
    }
  }
  return together.size > 0
    ? [...together.values()]
    : [{ units: [], tagPrefix: null, changelog: CHANGELOG, paths: [] }];
}

/** The newest tag of these units the checkout stands on. */
async function lastTag(directory: string, prefix: string): Promise<Released | null> {
  const { code, text } = await readGit(directory, [
    ...['for-each-ref', '--count=1', '--sort=-creatordate', '--merged=HEAD'],
    '--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)%00%(creatordate:unix)',
    `refs/tags/${prefix}[0-9]*`,
  ]);
  const [tag, object, commit, seconds] = text.split('\0');
  if (code !== 0 || !tag || !object) return null;
  return {
    version: tag.slice(prefix.length),
    sha: commit || object,
    at: new Date(Number(seconds) * 1_000).toISOString(),
  };
}

/** The deployment that serves now, by the history of this machine; production before any other place. */
async function lastDeployment(
  project: string,
  history: string,
): Promise<Released | null> {
  const { releases } = await readNodeReleases(
    { project, kind: 'deployment', outcomes: ['verified'], allNodes: true, limit: 50 },
    history,
  );
  const inProduction = releases.find(
    ({ identity }) => 'environment' in identity && identity.environment === 'production',
  );
  const last = inProduction ?? releases[0];
  return last === undefined
    ? null
    : { version: last.version, sha: last.sha, at: last.finishedAt ?? last.updatedAt };
}

/** The sections the changelog has now and did not have in the release. */
async function newSections(
  directory: string,
  file: string,
  released: Released,
): Promise<ChangelogSection[]> {
  const [now, then] = await Promise.all([
    readBoundedRegularFileOrNull(path.join(directory, file), CHANGELOG_MAX_BYTES),
    readGit(
      directory,
      ['cat-file', 'blob', `${released.sha}:${file}`],
      CHANGELOG_MAX_BYTES,
    ),
  ]);
  if (now === null) return [];
  const old = new Map(
    (then.code === 0 ? readChangelogSections(then.text) : []).map(
      ({ version, notes }) => [version, notes],
    ),
  );
  return readChangelogSections(now).filter(({ version, notes }) =>
    version === 'Unreleased'
      ? notes.trim() !== '' && notes !== old.get(version)
      : !old.has(version) && version !== released.version,
  );
}

async function partOf(
  directory: string,
  project: string,
  history: string,
  { changelog, paths, tagPrefix, units }: ReleasedTogether,
): Promise<Part | null> {
  const released =
    (tagPrefix === null ? null : await lastTag(directory, tagPrefix)) ??
    (await lastDeployment(project, history));
  if (released === null) return null;
  const [sections, commitCount] = await Promise.all([
    newSections(directory, changelog, released),
    countCommits(directory, released.sha, 'HEAD', paths),
  ]);
  if (sections.length === 0 && !commitCount) return null;
  const commits =
    commitCount === null
      ? []
      : ((await listCommits(directory, `${released.sha}..HEAD`, COMMITS_TOLD, paths)) ??
        []);
  return {
    units,
    released,
    commitCount,
    commits,
    sections: sections.map(({ version, date, summary, notes }) => ({
      version,
      date,
      summary: summary ?? null,
      notes,
    })),
  };
}

/** The tasks of a project closed after a moment, going by the time their files were last written. */
async function tasksClosedSince(
  { checkouts }: MachineProject,
  since: string,
): Promise<UpcomingRelease['closedTasks']> {
  const reader = createTaskCardReader();
  const closed: UpcomingRelease['closedTasks'] = [];
  for (const { dir } of checkouts) {
    const done = path.join(dir, 'docs/backlog/done');
    const names = await readdirOrEmpty(done);
    const touched = await mapConcurrently(names, {
      limit: 16,
      run: async (name) => {
        const file = await statOrNull(path.join(done, name));
        return file !== null && file.mtimeMs > Date.parse(since) ? name : null;
      },
    });
    const recent = new Set(touched);
    if (!touched.some((name) => name !== null)) continue;
    const { cards } = await reader.read(dir, {
      stages: ['done'],
      named: (name) => recent.has(name),
    });
    for (const { completed, name, title } of cards)
      if (completed === null || (momentRange(completed)?.to ?? 0) > Date.parse(since))
        closed.push({ name, title, completed });
  }
  return closed
    .sort((one, other) => (other.completed ?? '').localeCompare(one.completed ?? ''))
    .slice(0, TASKS_TOLD);
}

async function upcomingOf(
  project: MachineProject,
  history: string,
): Promise<UpcomingRelease | null> {
  const { project: key, productName } = project;
  const source = project.checkouts.find(({ role }) => role === 'source');
  if (key === null || source === undefined) return null;
  const parts: Part[] = [];
  let problem: string | null = null;
  try {
    for (const together of await releasedTogether(source.dir)) {
      const part = await partOf(source.dir, key, history, together);
      if (part !== null) parts.push(part);
    }
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (parts.length === 0 && problem === null) return null;
  const since = parts.map(({ released }) => released.at).sort()[0];
  return {
    project: key,
    productName: productName ?? null,
    repository: source.repository,
    directory: source.dir,
    parts,
    closedTasks: since === undefined ? [] : await tasksClosedSince(project, since),
    problem,
  };
}

const withoutTexts = (one: UpcomingRelease): UpcomingRelease => ({
  ...one,
  parts: one.parts.map(({ commits: _commits, sections, ...part }) => ({
    ...part,
    sections: sections.map(({ notes: _notes, ...section }) => section),
  })),
});

/**
 * What this machine has that nobody has released: its projects, as `devkit projects` finds them, each with what the
 * changelog says since the last release, the commits and the closed tasks. A project that was never released from
 * a tag or a deployment this machine knows of is left out: there is nothing to count from.
 */
export async function readUpcomingReleases(
  options: {
    history?: string;
    project?: string;
    /** The text of the changelog and the commits, of one project only. */
    texts?: boolean;
    /** Directories to find the projects from on a machine that does not name their folder, before those packages
     * were published from. */
    near?: readonly string[];
  } = {},
): Promise<UpcomingReleases> {
  const history = options.history ?? releaseHistoryRoot();
  const machine = await projectsOfHistory(history, options.near);
  if (machine.status !== 'found')
    return { releases: [], problem: `${machine.reason}: ${machine.detail}` };
  const asked = machine.projects.filter(
    ({ project }) =>
      project !== null && (options.project === undefined || project === options.project),
  );
  const read = await mapConcurrently(asked, {
    limit: PROJECTS_READ_AT_ONCE,
    run: (project) => upcomingOf(project, history),
  });
  const upcoming = read.filter((one) => one !== null);
  const withTexts = options.texts === true && options.project !== undefined;
  return {
    releases: withTexts ? upcoming : upcoming.map(withoutTexts),
    problem: null,
  };
}
