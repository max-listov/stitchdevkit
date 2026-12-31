import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { newDocumentId } from '../src/document-id.ts';
import {
  impliedReleaseRequirements,
  type KnownPublication,
  type ReleaseHistoryReader,
  readKnownPublications,
  resolveReleaseRequirementsInHistory,
} from '../src/release-history-requirements.ts';
import { ReleaseRequirementSchema } from '../src/release-requirements.ts';
import { runTaskCli } from '../src/task-cli.ts';
import { findTask } from '../src/task-find.ts';
import { taskBacklog } from './fixtures/task-backlog.ts';

const TASK = 'example/library:2026-10-01-feature.md';
const ITEM = '83e5f468-d61d-4e72-8039-cbaab1c60860';
const NUMBER = newDocumentId();
const COMPLETE_SINCE = '2026-06-01T00:00:00.000Z';
const coordinates = { task: TASK, project: 'library', registry: 'npm', package: 'lib' };
const exact = (version: string) =>
  ReleaseRequirementSchema.parse({ ...coordinates, version });
const carrying = (id: string) =>
  ReleaseRequirementSchema.parse({
    ...coordinates,
    requires: 'work-item',
    workItem: { kind: 'work-item', id },
  });
type Release = Awaited<ReturnType<ReleaseHistoryReader>>['releases'][number];
const publication = (
  version: string,
  startedAt: string,
  workItems: (string | { workItemId: string; file: string })[] = [],
): Release => ({
  identity: {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'library',
    registry: 'npm',
    packageName: 'lib',
  },
  sha: 'a'.repeat(40),
  startedAt,
  version,
  workItems: workItems.map((item) => ({
    repositoryId: 'example/library',
    ...(typeof item === 'string' ? { workItemId: item } : item),
  })),
});
const RELEASES = [
  publication('1.4.0', '2026-07-02T00:00:00.000Z', [
    ITEM,
    '2026-10-01-feature',
    { workItemId: NUMBER, file: '2026-10-02-second.md' },
  ]),
  publication('1.2.0', '2026-06-02T00:00:00.000Z'),
  publication('1.0.0', '2026-05-02T00:00:00.000Z'),
];
/** A history that answers one release a page, and only of the project it was asked about. */
const read: ReleaseHistoryReader = ({ cursor, outcomes, project }) => {
  expect(outcomes).toEqual(['verified']);
  const at = Number(cursor ?? 0);
  const of = project === undefined || project === 'library' ? RELEASES : [];
  return Promise.resolve({
    releases: of.slice(at, at + 1),
    nextCursor: at + 1 < of.length ? String(at + 1) : null,
    completeSince: COMPLETE_SINCE,
  });
};
const statesOf = async (...requirements: ReturnType<typeof exact>[]) =>
  (await resolveReleaseRequirementsInHistory({ requirements, read })).results.map(
    (one) =>
      one.status === 'satisfied'
        ? one.publication.version
        : `${one.status}: ${one.reason}`,
  );

test('a published version and a task a version carries are found, whatever page they stand on', async () => {
  expect(await statesOf(exact('1.0.0'), exact('1.4.0'), carrying(ITEM))).toEqual([
    '1.0.0',
    '1.4.0',
    '1.4.0',
  ]);
});

test('what has not come out waits, and what the history cannot know is not called unpublished', async () => {
  expect(
    await statesOf(
      exact('2.0.0'),
      /* Newer than one that came out while the history was complete. */
      exact('1.3.0'),
      carrying('90ae9a20-0a74-4baf-984f-cec97c0aa064'),
      exact('1.1.0'),
      exact('0.9.0'),
      ReleaseRequirementSchema.parse({
        ...coordinates,
        project: 'other',
        version: '1.0.0',
      }),
    ),
  ).toEqual([
    'waiting: not-published',
    'waiting: not-published',
    'waiting: work-item-mapping-absent',
    'unavailable: history-expired',
    'unavailable: history-expired',
    'unavailable: history-unavailable',
  ]);
});

test('a dependency on a package waits for its publication without being told to', async () => {
  const { publications: known } = await readKnownPublications(read);
  const card: Parameters<
    typeof impliedReleaseRequirements
  >[0]['dependencies'][number]['card'] = {
    category: 'feature',
    completed: '2026-07-03 10:00 +00:00',
    stage: 'done',
    id: null,
  };
  const implied = (
    more: Partial<typeof card> = {},
    input: { project?: string; ref?: string; known?: readonly KnownPublication[] } = {},
  ) =>
    impliedReleaseRequirements({
      project: input.project ?? 'app',
      declared: [],
      dependencies: [
        { ref: input.ref ?? TASK, project: 'library', card: { ...card, ...more } },
      ],
      known: input.known ?? known,
    });
  const at = (address: string) =>
    ReleaseRequirementSchema.parse({
      ...coordinates,
      task: address,
      requires: 'work-item',
      workItem: { kind: 'task-address', address },
    });
  /* By its file while no version names its number, by the number once one does, whatever the file is called now. */
  expect(implied()).toEqual([at(TASK)]);
  expect(implied({ id: newDocumentId() })).toEqual([at(TASK)]);
  const renamed = 'example/library:2026-10-02-renamed.md';
  const byNumber = implied({ id: NUMBER }, { ref: renamed });
  expect(byNumber).toEqual([{ ...carrying(NUMBER), task: renamed }]);
  expect(
    await statesOf(
      ...implied(),
      ...byNumber,
      at('example/library:2026-10-02-second.md'),
      at(renamed),
    ),
  ).toEqual(['1.4.0', '1.4.0', '1.4.0', 'waiting: work-item-mapping-absent']);
  expect(implied({ category: 'ops' })).toEqual([]);
  expect(implied({}, { project: 'library' })).toEqual([]);
  /* Closed before any version said what it carries: none will ever name it. */
  expect(implied({ completed: '2026-07-01 10:00 +00:00' })).toEqual([]);
  expect(implied({}, { known: known.map((one) => ({ ...one, workItems: [] })) })).toEqual(
    [],
  );
  /* A history from before the numbers names UUIDs only, and the card no longer says which is its own. */
  const uuids = known.map((one) => ({
    ...one,
    workItems: one.workItems.filter(
      ({ kind, ...item }) => 'id' in item && item.id === ITEM,
    ),
  }));
  expect(implied({}, { known: uuids })).toEqual([]);
  expect(
    impliedReleaseRequirements({
      project: 'app',
      declared: [exact('1.0.0')],
      dependencies: [{ ref: TASK, project: 'library', card }],
      known,
    }),
  ).toEqual([]);
});

test('the command answers for the tasks that name a publication and exits 1 while one waits', async () => {
  const { root, create } = await taskBacklog();
  await create('keep-one-format');
  await create('use-the-library');
  const lines: string[] = [];
  const run = (...args: string[]) => {
    lines.length = 0;
    return runTaskCli(['published', ...args], {
      cwd: root,
      environment: {},
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      readReleases: read,
    });
  };
  expect(await run()).toBe(0);
  expect(lines).toEqual(['no open task names a publication']);
  const { absolute: file } = await findTask(root, 'use-the-library');
  const text = await readFile(file, 'utf8');
  const needs = (version: string) =>
    writeFile(
      file,
      text.replace(
        '\n---\n',
        `\ndepends-on: ${TASK}\nrelease-requirements:\n  - ${JSON.stringify({ ...coordinates, version })}\n---\n`,
      ),
    );
  await needs('1.2.0');
  expect(await run()).toBe(0);
  expect(lines.join('\n')).toContain('  published: lib of library in npm, 1.2.0');
  await needs('2.0.0');
  expect(await run('use-the-library', '--json')).toBe(1);
  expect(JSON.parse(lines.join('\n')).tasks[0].published).toEqual([
    {
      task: TASK,
      project: 'library',
      registry: 'npm',
      package: 'lib',
      asked: '2.0.0',
      state: 'not-published',
      version: null,
      why: 'not-published',
    },
  ]);
});
