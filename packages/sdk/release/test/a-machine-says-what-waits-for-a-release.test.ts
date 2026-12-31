import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runReleaseHistoryCli } from '../src/release-history/cli.ts';
import { NodeReleaseHistoryPageWriterSchema } from '../src/release-history/contract.ts';
import { readNodeReleases } from '../src/release-history/read.ts';
import { readUpcomingReleases } from '../src/release-history/upcoming.ts';
import { keep, release } from './fixtures/release-history-machine.ts';

const tempRoot = temporaryRoots();

/** A folder with one project in it, its changelog and one commit. */
async function project(name: string, files: Record<string, string>) {
  const folder = await tempRoot('upcoming-');
  const root = path.join(folder, name, name);
  await mkdir(root, { recursive: true });
  await git(root, 'init', '--quiet');
  const write = async (written: Record<string, string>) => {
    for (const [file, text] of Object.entries(written)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), text);
    }
  };
  const save = async (message: string, written: Record<string, string>) => {
    await write(written);
    await git(root, 'add', '--all');
    await commit(root, message);
    return git(root, 'rev-parse', 'HEAD');
  };
  const identity = {
    repositoryId: `example/${name}`,
    project: name,
    policy: 'own-private',
  };
  const sha = await save('the first', {
    '.passport.json': JSON.stringify({ schemaVersion: 1, identity }),
    ...files,
  });
  const history = path.join(folder, 'history');
  const read = async (options: { project?: string; texts?: boolean } = {}) => {
    const { problem, releases } = await readUpcomingReleases({
      history,
      near: [root],
      ...options,
    });
    expect(problem).toBeNull();
    return releases;
  };
  return { root, history, sha, write, save, read };
}

const changelog = (...sections: string[]) => `# Changelog\n\n${sections.join('\n')}`;
const OLD = '## 1.0.0 — 2026-10-01\n\nThe first one.\n';
const NEXT = '## 1.1.0 — 2026-10-20\n\nOrders open faster.\n\n- A list.\n';
const unit = (id: string, prefix: string, folder: string) => ({
  id,
  tagPrefix: prefix,
  changelog: `${folder}/CHANGELOG.md`,
  shippingPaths: [folder],
});

test('a package has the sections and the commits since its tag, each part its own', async () => {
  const made = await project('kit', {
    'package.json': JSON.stringify({
      releaseUnits: [unit('kit', 'v', 'a'), unit('tui', 'tui-v', 'b')],
    }),
    'a/CHANGELOG.md': changelog(OLD),
    'b/CHANGELOG.md': changelog(OLD),
  });
  expect(await made.read()).toEqual([]);
  await git(made.root, 'tag', 'v1.0.0');
  await git(made.root, 'tag', 'tui-v1.0.0');
  expect(await made.read()).toEqual([]);

  const next = await made.save('faster orders', { 'a/code': 'one' });
  /* What nobody has committed yet waits as well. */
  await made.write({ 'a/CHANGELOG.md': changelog(NEXT, OLD) });
  const [upcoming, ...others] = await made.read({ project: 'kit', texts: true });
  expect(others).toEqual([]);
  expect(upcoming).toMatchObject({
    project: 'kit',
    repository: 'example/kit',
    problem: null,
    parts: [
      {
        units: ['kit'],
        released: { version: '1.0.0', sha: made.sha },
        commitCount: 1,
        commits: [{ sha: next, subject: 'faster orders' }],
        sections: [
          {
            version: '1.1.0',
            date: '2026-10-20',
            summary: 'Orders open faster.',
            notes: 'Orders open faster.\n\n- A list.',
          },
        ],
      },
    ],
  });
  expect(upcoming?.parts).toHaveLength(1);
  /* Without the texts of one project a list stays short. */
  const [short] = await made.read({ texts: true });
  expect(short?.parts[0]).not.toHaveProperty('commits');
  expect(short?.parts[0]?.sections[0]).not.toHaveProperty('notes');
  const page = await readNodeReleases({ limit: 1 }, made.history);
  NodeReleaseHistoryPageWriterSchema.parse({
    ...page,
    upcoming: { releases: [upcoming, short], problem: null },
  });
});

test('an application counts from its last deployment and tells its closed tasks', async () => {
  const made = await project('shop', {
    'package.json': '{}',
    'CHANGELOG.md': changelog('## Unreleased\n\nWas said before.\n', OLD),
  });
  const deployment = (minute: number, environment: string, sha: string) =>
    release(minute, {
      kind: 'deployment',
      identity: { schemaVersion: 1, projectId: 'shop', deploymentId: 'web', environment },
      version: `2026.10.${minute}`,
      sha,
    });
  const later = await made.save('later', { code: 'one' });
  await keep(made.history, [
    deployment(1, 'production', made.sha),
    /* A place to try things does not release them. */
    deployment(2, 'staging', later),
  ]);
  const task = (completed: string) =>
    `---\ntitle: Open orders faster\nstatus: done\ncompleted: ${completed}\n---\n\n# Open orders faster\n`;
  await made.write({
    'docs/backlog/done/2026-10-09-old.md': task('2026-10-09 10:00 +00:00'),
    'docs/backlog/done/2026-10-10-orders.md': task('2026-10-11 10:00 +00:00'),
  });
  const [upcoming] = await made.read();
  expect(upcoming).toMatchObject({
    parts: [
      { units: [], released: { version: '2026.10.1' }, commitCount: 1, sections: [] },
    ],
    closedTasks: [{ name: '2026-10-10-orders.md', title: 'Open orders faster' }],
  });
  await made.write({
    'CHANGELOG.md': changelog('## Unreleased\n\nWas said before. And more.\n', OLD),
  });
  expect((await made.read())[0]?.parts[0]?.sections).toMatchObject([
    { version: 'Unreleased', summary: 'Was said before. And more.' },
  ]);
  const lines: string[] = [];
  await runReleaseHistoryCli({
    args: ['upcoming'],
    cwd: made.root,
    place: { root: made.history },
    write: (line) => lines.push(line),
  });
  expect(lines.join('\n')).toContain('shop: 1 task(s) closed since the last release');
});

test('a changelog that cannot be read is said, and does not hide the project', async () => {
  const made = await project('kit', {
    'package.json': JSON.stringify({ releaseUnits: [unit('kit', 'v', 'a')] }),
    'a/CHANGELOG.md': changelog(OLD),
  });
  await git(made.root, 'tag', 'v1.0.0');
  await made.write({ 'a/CHANGELOG.md': changelog(OLD, OLD) });
  const [upcoming] = await made.read();
  expect(upcoming).toMatchObject({ project: 'kit', parts: [] });
  expect(upcoming?.problem).toContain('1.0.0');
});

test('a machine whose projects nobody can find says so, and one that published finds them', async () => {
  const made = await project('kit', {
    'package.json': JSON.stringify({ releaseUnits: [unit('kit', 'v', 'a')] }),
    'a/CHANGELOG.md': changelog(OLD),
  });
  await git(made.root, 'tag', 'v1.0.0');
  await made.save('faster orders', { 'a/code': 'one' });
  const { history } = made;
  expect(await readUpcomingReleases({ history })).toEqual({
    releases: [],
    problem: expect.stringContaining('not-declared'),
  });
  await keep(history, [release(1, { cwd: made.root })]);
  expect(await readUpcomingReleases({ history })).toMatchObject({
    releases: [{ project: 'kit' }],
    problem: null,
  });
});
