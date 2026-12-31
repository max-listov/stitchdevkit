import { describe, expect, test } from 'bun:test';
import { readdir, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type NodePublication,
  readNodePublications,
} from 'stitchdevkit/release/run-observation';
import type { ProcessOwnerEvidence } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { roots } from '../src/node/observation/observation-journal-layout.ts';
import { declarePublicationCandidateLocked } from '../src/publication/candidate-observer.ts';
import {
  conductPublication,
  publicationObserveArgv,
} from '../src/publication/conductor.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
  type PublicationTransition,
} from '../src/publication/observation.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import type { PublicationPublisher } from '../src/publication/publisher-contract.ts';
import { publisherEnvironment } from '../src/publication/publisher-process.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import {
  AGENT_ACTOR,
  makeDeclaration,
  npmIdentity,
} from './fixtures/publication-sibling-fixture.ts';

const tempRoot = temporaryRoots();

const SHA = 'a'.repeat(40);
const STAGES = ['gate', 'ci', 'npm'];
const PUBLISHER: PublicationPublisher = {
  pid: 4242,
  process: { platform: 'linux', bootId: 'boot', namespace: 'pid', startId: '1' },
};
const at = (time: string) => `2026-10-10T${time}.000Z`;

function declared(
  overrides: Partial<PublicationRunDeclaration> = {},
): PublicationRunDeclaration {
  return {
    identity: npmIdentity(),
    invocationId: crypto.randomUUID(),
    sha: SHA,
    version: '1.2.3',
    tag: 'v1.2.3',
    plannedStages: STAGES,
    actor: AGENT_ACTOR,
    attemptNumber: 2,
    ...overrides,
  };
}

async function record(
  root: string,
  run: PublicationRunDeclaration,
  stage: string,
  time: string,
  transition: Partial<PublicationTransition> = {},
): Promise<void> {
  await appendPublicationEvent({
    root,
    run,
    transition: {
      stage,
      state: 'running',
      transitionOrdinal: run.plannedStages.indexOf(stage) + 1,
      occurredAt: at(time),
      ...transition,
    },
  });
}

const ended = (durationMs: number) => ({ durationMs, transitionKey: 'stage-completed' });

async function read(
  root: string,
  time: string,
  owner: ProcessOwnerEvidence = { liveness: 'alive', identity: 'matched' },
): Promise<readonly NodePublication[]> {
  const snapshot = await readNodePublications({
    publicationRoot: root,
    now: () => new Date(at(time)),
    probeOwner: async () => owner,
  });
  if (snapshot.status !== 'ok') throw new Error(snapshot.detail);
  return snapshot.publications;
}

describe('a publication in flight', () => {
  test('carries its session, its stage, its plan and when it should end; a mirror is not a second release', async () => {
    const root = await tempRoot('node-publications-');
    const earlier = declared({ version: '1.2.2', sha: 'b'.repeat(40) });
    await record(root, earlier, 'gate', '08:00:00');
    await record(root, earlier, 'gate', '08:01:00', ended(60_000));
    await record(root, earlier, 'ci', '08:01:00');
    await record(root, earlier, 'ci', '08:06:00', ended(300_000));
    await record(root, earlier, 'npm', '08:06:00');
    await record(root, earlier, 'npm', '08:08:00', {
      state: 'verified',
      durationMs: 120_000,
    });
    const run = declared();
    await record(root, run, 'gate', '10:00:00');
    await record(root, run, 'gate', '10:01:00', ended(60_000));
    await record(root, run, 'ci', '10:01:00');
    await declarePublicationCandidateLocked({
      root,
      declaration: makeDeclaration(SHA, { declaredAt: at('10:01:30') }),
    });

    const publications = await read(root, '10:03:00');
    expect(publications).toHaveLength(1);
    expect(publications[0]).toMatchObject({
      invocationId: run.invocationId,
      projectId: 'example-package',
      registry: 'npm',
      version: '1.2.3',
      sha: SHA,
      attemptNumber: 2,
      actor: AGENT_ACTOR,
      publisher: 'unrecorded',
      state: 'running',
      stage: 'ci',
      stageStartedAt: at('10:01:00'),
      plannedStages: STAGES,
      completedStages: 1,
      startedAt: at('10:00:00'),
      updatedAt: at('10:01:00'),
      finishedAt: null,
      /* Three of the usual five minutes of `ci` are ahead, and the two of `npm`. */
      expectedFinishAt: at('10:08:00'),
      mirrors: [
        { registry: 'github-release', stage: 'intent', updatedAt: at('10:01:30') },
      ],
    });
  });

  test('names every planned stage with its times, and one it left no record of is not passed', async () => {
    const root = await tempRoot('node-publications-');
    const run = declared({ plannedStages: ['gate', 'lint', 'ci', 'npm', 'verify'] });
    await record(root, run, 'gate', '10:00:00');
    await record(root, run, 'gate', '10:01:00', ended(59_900));
    /* A publisher that writes no end: the next stage says it. */
    await record(root, run, 'ci', '10:02:00');
    await record(root, run, 'npm', '10:05:00');
    const [publication] = await read(root, '10:06:00');
    const stage = (
      number: number,
      name: string,
      status: NodePublication['stages'][number]['status'],
      times: readonly [string, string | null, number | null] | null,
    ) => ({
      name,
      number,
      status,
      startedAt: times ? at(times[0]) : null,
      finishedAt: times?.[1] ? at(times[1]) : null,
      durationMs: times?.[2] ?? null,
    });
    expect(publication?.stages).toEqual([
      stage(1, 'gate', 'passed', ['10:00:00', '10:01:00', 59_900]),
      stage(2, 'lint', 'unrecorded', null),
      stage(3, 'ci', 'passed', ['10:02:00', '10:05:00', 180_000]),
      stage(4, 'npm', 'running', ['10:05:00', null, null]),
      stage(5, 'verify', 'pending', null),
    ]);
    await record(root, run, 'npm', '10:07:00', { state: 'failed', durationMs: 120_000 });
    const [failed] = await read(root, '10:08:00');
    expect(failed?.stages.slice(3)).toEqual([
      stage(4, 'npm', 'failed', ['10:05:00', '10:07:00', 120_000]),
      stage(5, 'verify', 'pending', null),
    ]);
  });

  test('is running while its publisher lives, however long it is silent, and aborted once it is gone', async () => {
    const root = await tempRoot('node-publications-');
    const run = declared({ publisher: PUBLISHER });
    await record(root, run, 'gate', '10:00:00');
    expect((await read(root, '15:00:00'))[0]).toMatchObject({
      state: 'running',
      publisher: 'alive',
    });
    const gone: ProcessOwnerEvidence = { liveness: 'gone', identity: 'pid-gone' };
    expect((await read(root, '10:05:00', gone))[0]).toMatchObject({
      state: 'aborted',
      publisher: 'gone',
      stage: 'gate',
      finishedAt: null,
      expectedFinishAt: null,
    });
    expect(await read(root, '10:11:00', gone)).toEqual([]);
  });

  test('without a named publisher is not believed once another attempt began or two hours passed', async () => {
    const root = await tempRoot('node-publications-');
    const abandoned = declared();
    await record(root, abandoned, 'gate', '10:00:00');
    expect((await read(root, '11:59:00'))[0]?.state).toBe('running');
    expect(await read(root, '12:01:00')).toEqual([]);
    const next = declared({ sha: 'c'.repeat(40) });
    await record(root, next, 'gate', '10:05:00');
    expect(
      (await read(root, '10:06:00')).map((entry) => [entry.invocationId, entry.state]),
    ).toEqual([
      [next.invocationId, 'running'],
      [abandoned.invocationId, 'aborted'],
    ]);
  });

  test('that ended is told for ten minutes, a failed one with its reason, a replaced one not at all', async () => {
    const root = await tempRoot('node-publications-');
    const stale = declared({ version: '1.2.1', sha: 'd'.repeat(40) });
    await record(root, stale, 'gate', '09:00:00');
    const failed = declared();
    await record(root, failed, 'gate', '10:00:00');
    await record(root, failed, 'gate', '10:02:00', {
      state: 'failed',
      durationMs: 120_000,
      detail: 'bun exited 1',
    });
    expect((await read(root, '10:12:00'))[0]).toMatchObject({
      state: 'failed',
      stage: 'gate',
      completedStages: 0,
      finishedAt: at('10:02:00'),
      detail: 'bun exited 1',
    });
    expect(await read(root, '10:12:01')).toEqual([]);

    const done = declared({ sha: 'e'.repeat(40) });
    await record(root, done, 'npm', '10:03:00', { state: 'verified', durationMs: 1_000 });
    expect(
      (await read(root, '10:04:00')).map((entry) => [entry.state, entry.startedAt]),
    ).toEqual([
      /* The one transition on record is of the last stage: when the run began nobody wrote. */
      ['verified', null],
      ['failed', at('10:00:00')],
    ]);
  });
});

describe('the publisher of a run', () => {
  const observe = (
    root: string,
    environment: Record<string, string>,
    invocationId: string,
  ) =>
    runPublicationObserve({
      args: [
        ['--root', root],
        ['--project', 'example-package'],
        ['--registry', 'npm'],
        ['--package', 'example-package'],
        ['--version', '1.2.3'],
        ['--sha', SHA],
        ['--run', invocationId],
        ['--stages', 'gate,npm'],
        ['--stage', 'gate'],
        ['--state', 'running'],
      ].flat(),
      write: () => {},
      environment,
    });

  test('is named by the environment of `publication-observe` and proven by the real process', async () => {
    const root = await tempRoot('node-publications-');
    const invocationId = crypto.randomUUID();
    expect(await observe(root, await publisherEnvironment(), invocationId)).toBe(0);
    const snapshot = await readNodePublications({ publicationRoot: root });
    expect(snapshot).toMatchObject({
      status: 'ok',
      publications: [{ invocationId, publisher: 'alive', state: 'running' }],
    });
    /* A repeated transition keeps the process that made it and is not a conflict. */
    expect(await observe(root, {}, invocationId)).toBe(0);
    expect(await readNodePublications({ publicationRoot: root })).toMatchObject({
      publications: [{ publisher: 'alive' }],
    });
  });
});

describe('a journal that cannot be read is not an empty one', () => {
  test('read again tells of a new record, a removed one and a broken one', async () => {
    const root = await tempRoot('node-publications-again-');
    const run = declared();
    await record(root, run, 'gate', '10:00:00');
    const { entries } = roots(root);
    const past = new Date(Date.now() - 60_000);
    const names = () => readdir(entries).then((all) => all.sort());
    const stageOf = async () => (await read(root, '10:05:00'))[0]?.stage ?? null;
    /* A file written less than a second ago is not remembered at all, so the wait is for the memory to begin. */
    const remembered = async (file: string) =>
      until(async () => Date.now() - (await stat(file)).ctimeMs > 1_100);
    const [first = ''] = await names();
    await remembered(path.join(entries, first));
    expect(await stageOf()).toBe('gate');
    expect(await stageOf()).toBe('gate');
    await record(root, run, 'ci', '10:01:00');
    expect(await stageOf()).toBe('ci');
    const [, second = ''] = await names();
    const file = path.join(entries, second);
    await remembered(file);
    expect(await stageOf()).toBe('ci');
    /* Broken where it lies, with its length and its time kept: the directory does not move. */
    const text = await readFile(file, 'utf8');
    await utimes(file, past, past);
    await remembered(file);
    expect(await stageOf()).toBe('ci');
    await writeFile(file, text.replace('"running"', '"runnin?"'));
    await utimes(file, past, past);
    const broken = await readNodePublications({ publicationRoot: root });
    expect(broken).toMatchObject({ status: 'unavailable', reason: 'record-invalid' });
    await unlink(file);
    expect(await stageOf()).toBe('gate');
  });

  test('a machine that never published has nothing in flight', async () => {
    const root = await tempRoot('node-publications-');
    expect(await read(root, '10:00:00')).toEqual([]);
  });

  test('a broken record and an unreadable folder are refused by name', async () => {
    const root = await tempRoot('node-publications-');
    await record(root, declared(), 'gate', '10:00:00');
    const { entries } = roots(root);
    const [name] = await readdir(entries);
    await Bun.write(path.join(entries, name ?? ''), '{"eventType":');
    expect(await readNodePublications({ publicationRoot: root })).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });

    const blocked = await tempRoot('node-publications-');
    await Bun.write(roots(blocked).entries, 'not a folder');
    expect(await readNodePublications({ publicationRoot: blocked })).toMatchObject({
      status: 'unavailable',
      reason: 'journal-unreadable',
    });
  });

  test('carries checkout cwd from conductPublication and publication-observe --cwd, and reads older records without cwd as null', async () => {
    const root = await tempRoot('node-publications-cwd-');
    const repoDir = await tempRoot('node-publications-repo-');

    /* Legacy record without cwd reads cleanly with cwd: null. */
    const legacy = declared({ version: '1.0.0', sha: 'f'.repeat(40) });
    await record(root, legacy, 'gate', '10:00:00');
    const legacyShown = await read(root, '10:01:00');
    expect(legacyShown[0]?.cwd).toBeNull();

    /* New publication conducted with explicit cwd propagates --cwd through publication-observe into readNodePublications and readPublicationRuns. */
    const conductedId = crypto.randomUUID();
    const recordedArgvs: string[][] = [];
    const outcome = await conductPublication({
      publication: {
        identity: {
          projectId: 'example-package',
          registry: 'npm',
          packageName: 'example-package',
        },
        id: conductedId,
        version: '1.2.4',
        sha: SHA,
        tag: 'v1.2.4',
        cwd: repoDir,
        stages: ['gate', 'npm'],
        publishStage: 'npm',
        ciUrl: null,
        releaseUrl: null,
      },
      stages: [
        { name: 'gate', run: async () => {} },
        { name: 'npm', run: async () => {} },
      ],
      journal: async (current, transition) => {
        const argv = publicationObserveArgv(current, transition);
        recordedArgvs.push(argv);
        const exitCode = await runPublicationObserve({
          args: ['--root', root, ...argv.slice(1)],
          now: new Date(at('10:02:00')),
          write: () => {},
        });
        return exitCode === 0 ? null : `exit ${exitCode}`;
      },
      report: () => {},
      clock: () => 0,
    });
    expect(outcome.state).toBe('verified');
    expect(recordedArgvs[0]).toEqual(
      expect.arrayContaining(['--cwd', path.resolve(repoDir)]),
    );

    const shown = await read(root, '10:03:00');
    const published = shown.find((entry) => entry.invocationId === conductedId);
    expect(published?.cwd).toBe(path.resolve(repoDir));

    const page = await readPublicationRuns({ root, strict: true });
    expect(page.status).toBe('ok');
    if (page.status === 'ok') {
      const folded = page.runs.find((entry) => entry.invocationId === conductedId);
      const foldedLegacy = page.runs.find(
        (entry) => entry.invocationId === legacy.invocationId,
      );
      expect(folded?.cwd).toBe(path.resolve(repoDir));
      expect(foldedLegacy?.cwd).toBeUndefined();
    }

    /* Without repositoryRoot or cwd, conductPublication defaults cwd to process.cwd(). */
    const defaultArgvs: string[][] = [];
    await conductPublication({
      publication: {
        identity: {
          projectId: 'example-package',
          registry: 'npm',
          packageName: 'example-package',
        },
        id: crypto.randomUUID(),
        version: '1.2.5',
        sha: SHA,
        tag: null,
        stages: ['gate'],
        publishStage: 'gate',
        ciUrl: null,
        releaseUrl: null,
      },
      stages: [{ name: 'gate', run: async () => {} }],
      journal: async (current, transition) => {
        defaultArgvs.push(publicationObserveArgv(current, transition));
        return null;
      },
      report: () => {},
      clock: () => 0,
    });
    expect(defaultArgvs[0]).toEqual(expect.arrayContaining(['--cwd', process.cwd()]));
  });
});
