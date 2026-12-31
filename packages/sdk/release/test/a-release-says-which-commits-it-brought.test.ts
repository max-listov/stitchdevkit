import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { readReleaseCommits } from '../src/release-history/commits.ts';
import { createReleaseHistoryFollower } from '../src/release-history/follow.ts';
import { readNodeRelease, readNodeReleases } from '../src/release-history/read.ts';
import { keep, release } from './fixtures/release-history-machine.ts';

const tempRoot = temporaryRoots();
const SHOP: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};
const KIT = {
  schemaVersion: 1,
  kind: 'publication',
  projectId: 'kit',
  registry: 'npm',
  packageName: 'kit',
} as const;

/** A repository with a commit for each subject; answers with their names in that order. */
async function repository(root: string, ...subjects: string[]): Promise<string[]> {
  await mkdir(root, { recursive: true });
  await git(root, 'init', '--quiet');
  const made: string[] = [];
  for (const subject of subjects) {
    await writeFile(path.join(root, 'file'), subject);
    await git(root, 'add', '--all');
    await commit(root, `${subject}\n\nThe body is not told.`);
    made.push(await git(root, 'rev-parse', 'HEAD'));
  }
  return made;
}

async function machine() {
  const base = await tempRoot('release-commits-');
  const places = {
    root: path.join(base, 'release-history'),
    publications: path.join(base, 'publications'),
    checkout: path.join(base, 'checkout'),
    shop: path.join(base, 'shop'),
  };
  await Promise.all([mkdir(places.publications), mkdir(places.shop)]);
  const follower = () =>
    createReleaseHistoryFollower({
      root: places.root,
      publicationRoot: places.publications,
      deployments: () => Promise.resolve([{ identity: SHOP, runtimeRoot: places.shop }]),
    });
  return { ...places, follower };
}

const say = (
  root: string,
  observation: ReleaseObservationIdentity | typeof KIT,
  id: string,
  sha: string,
  minute: number,
  payload: Record<string, unknown>,
) =>
  appendObservationEvent(root, {
    eventId: `event-${id}-${minute}`,
    eventType:
      'registry' in observation ? 'release.publication/v1' : 'release.lifecycle/v1',
    occurredAt: new Date(Date.UTC(2026, 9, 10, 9, minute)).toISOString(),
    observation,
    sha,
    invocationId: id,
    attemptId: null,
    payload,
  });

test('a deployment brings the commits since what served before it', async () => {
  const node = await machine();
  const [first = '', second = '', third = ''] = await repository(
    path.join(node.shop, 'repo.git'),
    'one',
    'two',
    'three',
  );
  const id = crypto.randomUUID();
  const words = { previousSha: first, command: 'deploy' };
  await say(node.shop, SHOP, id, third, 1, { ...words, state: 'verified' });
  await node.follower().follow();
  const commits = [
    { sha: third, subject: 'three' },
    { sha: second, subject: 'two' },
  ];
  expect(await readNodeRelease(id, node.root)).toMatchObject([
    { commitSubject: 'three', previousSha: first, commitCount: 2, commits },
  ]);
  /* The list has the count; the commits come with the texts. */
  const [listed] = (await readNodeReleases({}, node.root)).releases;
  expect(listed).toMatchObject({ commitCount: 2 });
  expect(listed).not.toHaveProperty('commits');
  const { mark, releases } = await readNodeReleases({ texts: true }, node.root);
  expect(releases).toMatchObject([{ commits }]);
  /* A start of the service that has nothing new to tell changes nothing. */
  await node.follower().follow();
  expect((await readNodeReleases({}, node.root)).mark).toBe(mark);
});

test('a running release whose commit is not here yet gets it with a later word', async () => {
  const node = await machine();
  const id = crypto.randomUUID();
  const other = path.join(node.shop, '../elsewhere');
  const [sha = ''] = await repository(other, 'one');
  const follower = node.follower();
  await say(node.shop, SHOP, id, sha, 1, { state: 'running' });
  await follower.follow();
  expect(await readNodeRelease(id, node.root)).toMatchObject([{ commitSubject: null }]);
  await git(other, 'clone', '--quiet', '--bare', '.', path.join(node.shop, 'repo.git'));
  await say(node.shop, SHOP, id, sha, 2, { state: 'verified' });
  await follower.follow();
  expect(await readNodeRelease(id, node.root)).toMatchObject([
    { outcome: 'verified', commitSubject: 'one', commitCount: null, commits: [] },
  ]);
});

test('a publication brings the commits since the version before it', async () => {
  const node = await machine();
  const [first = '', , third = ''] = await repository(
    node.checkout,
    'one',
    'two',
    'three',
  );
  await keep(node.root, [
    release(1, { sha: first }),
    /* A version that did not come out is not what stood before. */
    release(2, { sha: third, outcome: 'failed' }),
  ]);
  const id = crypto.randomUUID();
  const words = { version: '2.0.0', cwd: node.checkout };
  await say(node.publications, KIT, id, third, 30, { ...words, state: 'running' });
  await node.follower().follow();
  expect(await readNodeRelease(id, node.root)).toMatchObject([
    {
      previousSha: first,
      commitCount: 2,
      commits: [{ subject: 'three' }, { subject: 'two' }],
    },
  ]);
  /* Its next words do not take them away. */
  await say(node.publications, KIT, id, third, 31, { ...words, state: 'verified' });
  await node.follower().follow();
  expect(await readNodeRelease(id, node.root)).toMatchObject([
    { outcome: 'verified', previousSha: first, commitCount: 2 },
  ]);
});

test('a way back, a strange commit and a repository that is gone bring no list and no error', async () => {
  const root = path.join(await tempRoot('release-commits-'), 'repository');
  const [first = '', second = ''] = await repository(root, 'one', 'two');
  expect(await readReleaseCommits(root, first, second)).toEqual({
    commitSubject: 'one',
    commitCount: null,
    commits: [],
  });
  expect(await readReleaseCommits(root, second, second)).toMatchObject({
    commitSubject: 'two',
    commitCount: 0,
    commits: [],
  });
  expect(await readReleaseCommits(root, 'b'.repeat(40), first)).toBeNull();
  expect(await readReleaseCommits(path.join(root, 'gone'), second, first)).toBeNull();
});
