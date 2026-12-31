import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { resolveNextPublicationAttemptNumber } from '../src/publication/attempt-number.ts';
import {
  commandPublicationJournal,
  conductPublication,
  type PublicationConductorJournal,
} from '../src/publication/conductor.ts';
import { readNodePublications } from '../src/publication/node-publications.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import { describePublicationRun } from '../src/publication/projection.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import { createReleaseHistoryFollower } from '../src/release-history/follow.ts';
import { readNodeReleases } from '../src/release-history/read.ts';

const tempRoot = temporaryRoots();
const IDENTITY = {
  projectId: 'example-project',
  registry: 'github',
  packageName: 'example-package',
};
const PLAN = ['tag', 'build', 'publish', 'install', 'attest'];
const URL = 'https://github.com/example/example-package/releases/tag/v1.2.3';
/** What each stage of the plan takes. */
const STAGE_MS = 1_000;

/** One machine that releases: every start of a release has a clock that goes on from the one before. */
async function machine(options: { olderCommand?: boolean } = {}) {
  const root = await tempRoot('devkit-release-parts-');
  let nowMs = Date.parse('2026-08-22T09:00:00.000Z');
  const now = () => new Date(nowMs);
  const journal: PublicationConductorJournal = commandPublicationJournal({
    publicationRoot: root,
    spawn: async (argv, environment) => ({
      exitCode: await runPublicationObserve({
        args: ['--root', root, ...argv.slice(1)],
        write: () => {},
        now: now(),
        /* A command installed before the conductor reads nothing of what it does not know. */
        environment: options.olderCommand ? {} : environment,
      }),
      stderr: '',
    }),
  });
  const release = async (input: {
    from?: string;
    until?: string;
    fails?: string;
    version?: string;
  }) => {
    const ran: string[] = [];
    const outcome = await conductPublication({
      publication: {
        identity: IDENTITY,
        id: randomUUID(),
        version: input.version ?? '1.2.3',
        sha: 'c'.repeat(40),
        tag: `v${input.version ?? '1.2.3'}`,
        cwd: null,
        actor: { kind: 'human', name: 'Release Owner' },
        stages: PLAN,
        publishStage: 'publish',
        ciUrl: null,
        releaseUrl: URL,
      },
      stages: PLAN.map((name) => ({
        name,
        run: async () => {
          ran.push(name);
          nowMs += STAGE_MS;
          if (name === input.fails) throw new Error(`${name} did not answer`);
        },
      })),
      from: input.from,
      until: input.until,
      journal,
      report: () => {},
      clock: () => nowMs,
      now,
    });
    return { ...outcome, ran };
  };
  const wait = (ms: number) => {
    nowMs += ms;
  };
  const history = async () => {
    const place = path.join(await tempRoot('devkit-release-parts-history-'), 'history');
    await createReleaseHistoryFollower({
      root: place,
      publicationRoot: root,
      deployments: async () => [],
    }).follow();
    return (await readNodeReleases({ kind: 'publication' }, place)).releases.toReversed();
  };
  const runs = async () => {
    const page = await readPublicationRuns({ root, limit: 200, strict: true });
    if (page.status !== 'ok') throw new Error(`journal unreadable: ${page.status}`);
    return page.runs;
  };
  const shown = async () => {
    const snapshot = await readNodePublications({ publicationRoot: root, now });
    if (snapshot.status !== 'ok') throw new Error(snapshot.detail);
    return snapshot.publications;
  };
  return { root, release, wait, history, runs, shown };
}

describe('a release made in parts', () => {
  test('is one record, verified once, with the stages and the time of every part', async () => {
    const node = await machine();
    const built = await node.release({ until: 'build' });
    expect(built).toMatchObject({
      state: 'paused',
      pausedBefore: 'publish',
      publishedAt: null,
      ran: ['tag', 'build'],
    });
    const [waiting] = await node.history();
    expect(waiting).toMatchObject({
      outcome: 'running',
      pausedBefore: 'publish',
      publishedAt: null,
      finishedAt: null,
      releaseUrl: null,
    });
    expect((await node.shown())[0]).toMatchObject({ state: 'paused', publishedAt: null });
    expect((await node.runs()).map(describePublicationRun)).toEqual([
      '… example-package@1.2.3 → github paused before publish',
    ]);

    node.wait(60 * 60_000);
    expect(await node.shown()).toEqual([]);
    const published = await node.release({ from: 'publish', until: 'publish' });
    const cameOut = '2026-08-22T10:00:03.000Z';
    expect(published).toMatchObject({
      id: built.id,
      state: 'paused',
      publishedAt: cameOut,
      ran: ['publish'],
    });
    expect((await node.history())[0]).toMatchObject({
      outcome: 'running',
      pausedBefore: 'install',
      publishedAt: cameOut,
      releaseUrl: URL,
    });

    node.wait(60_000);
    const installed = await node.release({ from: 'install' });
    expect(installed).toMatchObject({ id: built.id, state: 'verified' });

    const releases = await node.history();
    expect(releases).toHaveLength(1);
    expect(releases[0]).toMatchObject({
      id: built.id,
      outcome: 'verified',
      publishedAt: cameOut,
      pausedBefore: null,
      startedAt: '2026-08-22T09:00:00.000Z',
      timing: { totalMs: PLAN.length * STAGE_MS },
    });
    expect(releases[0]?.stages.map(({ name }) => name)).toEqual(PLAN);
    const [run, ...others] = await node.runs();
    expect(others).toEqual([]);
    expect(run?.stages.filter(({ state }) => state === 'verified')).toHaveLength(1);
    expect(run).toMatchObject({
      durationMs: PLAN.length * STAGE_MS,
      publishedAt: cameOut,
      pausedBefore: null,
    });
    expect((await node.shown())[0]).toMatchObject({
      state: 'verified',
      completedStages: PLAN.length,
      publishedAt: cameOut,
    });
  });

  test('says when its version came out as a release made at once does', async () => {
    const node = await machine();
    await node.release({});
    expect(await node.history()).toMatchObject([
      {
        outcome: 'verified',
        publishedAt: '2026-08-22T09:00:03.000Z',
        pausedBefore: null,
      },
    ]);
  });

  test('that failed to publish is out nowhere', async () => {
    const node = await machine();
    await node.release({ until: 'build' });
    const failed = await node.release({ from: 'publish', fails: 'publish' });
    expect(failed).toMatchObject({ state: 'failed', publishedAt: null });
    expect(await node.history()).toMatchObject([
      { outcome: 'failed', stage: 'publish', publishedAt: null, releaseUrl: null },
    ]);
  });

  test('that failed to install is out, and the second try is a second record that knows it', async () => {
    const node = await machine();
    const first = await node.release({ fails: 'install' });
    const cameOut = '2026-08-22T09:00:03.000Z';
    expect(first).toMatchObject({ state: 'failed', publishedAt: cameOut });
    node.wait(60_000);
    const second = await node.release({ from: 'install' });
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ state: 'verified', publishedAt: cameOut });
    expect(await node.history()).toMatchObject([
      { id: first.id, outcome: 'failed', stage: 'install', publishedAt: cameOut },
      { id: second.id, outcome: 'verified', publishedAt: cameOut },
    ]);
    /* The second record plans what it runs, so nothing in it waits for a stage it never takes. */
    expect((await node.runs()).at(-1)?.plannedStages).toEqual(['install', 'attest']);
  });

  test('goes on only where it stopped, and only for the same version', async () => {
    const node = await machine();
    const built = await node.release({ until: 'build' });
    const again = await node.release({ from: 'build', until: 'build' });
    expect(again.id).not.toBe(built.id);
    const other = await node.release({ from: 'publish', version: '1.2.4' });
    expect([built.id, again.id]).not.toContain(other.id);
    expect(other.publishedAt).not.toBeNull();
  });

  test('is one record also when the installed command is older than the conductor', async () => {
    const node = await machine({ olderCommand: true });
    const built = await node.release({ until: 'build' });
    await node.release({ from: 'publish' });
    expect(await node.history()).toMatchObject([{ id: built.id, outcome: 'verified' }]);
  });

  test('whose last part never ran is no failed try of the next version', async () => {
    const node = await machine();
    const attempt = async () =>
      await resolveNextPublicationAttemptNumber({ root: node.root, identity: IDENTITY });
    await node.release({ until: 'build' });
    expect(await attempt()).toBe(2);
    await node.release({ from: 'publish', until: 'publish' });
    expect(await attempt()).toBe(1);
  });
});

describe('a part that cannot be run is refused before its first stage', () => {
  test.each([
    [{ from: 'sign' }, 'unknown stage sign; stages are tag, build, publish'],
    [{ until: 'sign' }, 'unknown stage sign; stages are tag, build, publish'],
    [{ from: 'publish', until: 'tag' }, 'the stage tag comes before publish'],
  ])('%o', async (part, refusal) => {
    const node = await machine();
    await expect(node.release(part)).rejects.toThrow(refusal);
    expect(await node.runs()).toEqual([]);
  });

  test('a stage that publishes is one of the plan', async () => {
    await expect(
      conductPublication({
        publication: {
          identity: IDENTITY,
          id: randomUUID(),
          version: '1.2.3',
          sha: 'c'.repeat(40),
          cwd: null,
          stages: ['build'],
          publishStage: 'publish',
          ciUrl: null,
          releaseUrl: null,
        },
        stages: [{ name: 'build', run: async () => {} }],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('the stage that publishes is publish; stages are build');
  });
});

test('a journal that cannot be read costs the release its earlier parts and nothing else', async () => {
  const lines: string[] = [];
  const outcome = await conductPublication({
    publication: {
      identity: IDENTITY,
      id: randomUUID(),
      version: '1.2.3',
      sha: 'c'.repeat(40),
      cwd: null,
      stages: PLAN,
      publishStage: 'publish',
      ciUrl: null,
      releaseUrl: null,
    },
    stages: PLAN.map((name) => ({ name, run: async () => {} })),
    from: 'install',
    journal: Object.assign(async () => null, {
      earlierParts: async () => {
        throw new Error('EACCES');
      },
    }),
    report: (line) => lines.push(line),
  });
  expect(outcome).toMatchObject({ state: 'verified', journalFailures: 1 });
  expect(lines).toContain(
    'journal did not tell the earlier parts of the release: EACCES',
  );
});
