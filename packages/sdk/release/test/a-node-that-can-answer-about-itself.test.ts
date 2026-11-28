import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { NODE_COMMANDS } from '../src/node/commands/commands.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import type { NodeObservationSource } from '../src/node/observation/release-exporter.ts';
import { runNodeObservationSourcesRead } from '../src/node/observation/sources-read-cli.ts';
import {
  abandonedAttemptPaths,
  closeNodeAbandonedRuns,
} from '../src/node/release/abandoned-runs.ts';
import { runNodeAbandonedRuns } from '../src/node/release/abandoned-runs-cli.ts';
import {
  NodeCliUsageError,
  nodeJsonOption,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../src/node/release/cli-arguments.ts';

/**
 * Two things a node knew about itself and could not say, and one it could not
 * do without a release.
 *
 * The sweep that closes a run whose process stopped existing was correct and
 * uncallable: it ran from inside a release and only from there, so clearing the
 * record left by a dead run meant shipping the next one — a cheap action priced
 * as an expensive one, and impossible on a deployment that is not going to
 * release again. Measured on a live node: no `active.json`, exactly one attempt
 * in `running`, and nothing able to close it.
 *
 * The membership question is the same shape one layer up. Which deployments a
 * node follows, and by which of the two mutually displacing sources, was
 * discoverable only by reading the exporter; two consumers independently
 * concluded there was a second discovery path, and one was about to declare
 * `hostApps` and a runtime manifest that have nothing to do with the lane.
 */
const tempRoot = temporaryRoots();

const IDENTITY = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'production',
});

function attempt(input: { attemptId: string; status: 'running' | 'verified' }) {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: input.attemptId,
    invocationId: randomUUID(),
    observation: IDENTITY,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: input.status,
    stage: 'build',
    startedAt: '2026-08-26T02:52:53.111Z',
    finishedAt: input.status === 'running' ? null : '2026-08-26T02:53:10.570Z',
    transitionAt: '2026-08-26T02:53:10.570Z',
    transitionOrdinal: 3,
    failureCount: 0,
    failureKind: null,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
  });
}

/**
 * A deployment as a node finds one: a runtime root with a stale attempt, a
 * project-named latest pointer the node has never been told the name of, and
 * no live control file.
 */
async function deployment(input: { pointerName?: string } = {}): Promise<{
  runtimeRoot: string;
  attemptId: string;
  pointer: string;
}> {
  const root = await tempRoot('devkit-node-sweep-');
  const runtimeRoot = path.join(root, 'runtime');
  const stateRoot = path.join(runtimeRoot, 'state');
  const attemptsRoot = path.join(stateRoot, 'runtime', 'attempts');
  await mkdir(attemptsRoot, { recursive: true });
  const attemptId = randomUUID();
  const record = attempt({ attemptId, status: 'running' });
  const body = `${JSON.stringify(record, null, 2)}\n`;
  await writeFile(path.join(attemptsRoot, `${record.sha}-${attemptId}.json`), body);
  const pointer = path.join(stateRoot, input.pointerName ?? 'release-attempt.json');
  await writeFile(pointer, body);
  return { runtimeRoot, attemptId, pointer };
}

function source(runtimeRoot: string): NodeObservationSource {
  return {
    identity: IDENTITY,
    runtimeRoot,
    membership: 'checkpoint',
    accepted: true,
    active: true,
    ownerCursor: null,
  };
}

async function statusOf(file: string): Promise<string> {
  return ReleaseAttemptSchema.parse(JSON.parse(await readFile(file, 'utf8'))).status;
}

describe('a node that can answer about itself', () => {
  test('a stale record is cleared without shipping anything', async () => {
    const { runtimeRoot, attemptId, pointer } = await deployment();
    const result = await closeNodeAbandonedRuns({
      sources: [source(runtimeRoot)],
      now: () => new Date('2026-08-26T05:00:00.000Z'),
    });
    expect(result.schema).toBe('node-abandoned-runs/v1');
    expect(result.inspectedDeployments).toBe(1);
    expect(result.closedRuns).toBe(1);
    expect(result.deployments[0]?.closed[0]?.attemptId).toBe(attemptId);
    expect(result.deployments[0]?.closed[0]?.lastTrustworthyAt).toBe(
      '2026-08-26T02:53:10.570Z',
    );
    /* Both statements of the run's state move together, or neither is true. */
    const paths = abandonedAttemptPaths(runtimeRoot);
    expect(
      await statusOf(
        path.join(paths.attemptsRoot, `${'a'.repeat(40)}-${attemptId}.json`),
      ),
    ).toBe('abandoned');
    expect(await statusOf(pointer)).toBe('abandoned');
    const page = await readObservationJournal({ runtimeRoot });
    if (page.status !== 'ok') throw new Error('Journal unreadable');
    expect(
      page.records.map(
        (record) => z.object({ state: z.string() }).parse(record.payload).state,
      ),
    ).toEqual(['abandoned']);
  });

  test('the pointer is found whatever the project named it', async () => {
    const { runtimeRoot, pointer } = await deployment({
      pointerName: 'deploy-attempt-report.json',
    });
    await closeNodeAbandonedRuns({ sources: [source(runtimeRoot)] });
    expect(await statusOf(pointer)).toBe('abandoned');
  });

  test('a dry run says what it would do and writes nothing', async () => {
    const { runtimeRoot, attemptId, pointer } = await deployment();
    const result = await closeNodeAbandonedRuns({
      sources: [source(runtimeRoot)],
      dryRun: true,
    });
    expect(result.dryRun).toBe(true);
    expect(result.closedRuns).toBe(1);
    expect(result.deployments[0]?.closed[0]?.attemptId).toBe(attemptId);
    expect(result.deployments[0]?.closed[0]?.published).toBe(false);
    /* Nothing moved: not the archive, not the pointer, not the lane. */
    expect(await statusOf(pointer)).toBe('running');
    const page = await readObservationJournal({ runtimeRoot });
    if (page.status !== 'ok') throw new Error('Journal unreadable');
    expect(page.records).toEqual([]);
  });

  test('a live run is not closed by the sweep', async () => {
    const { runtimeRoot, attemptId, pointer } = await deployment();
    const control = path.join(runtimeRoot, 'state', 'runtime', 'control', 'active.json');
    await mkdir(path.dirname(control), { recursive: true });
    await writeFile(
      control,
      `${JSON.stringify({
        schemaVersion: 1,
        attemptId,
        sha: 'a'.repeat(40),
        command: 'deploy',
        stage: 'build',
        pid: process.pid,
        transportRunId: null,
        invocationId: randomUUID(),
        startedAt: '2026-08-26T02:52:53.111Z',
        updatedAt: '2026-08-26T02:53:10.570Z',
      })}\n`,
    );
    const result = await closeNodeAbandonedRuns({ sources: [source(runtimeRoot)] });
    expect(result.closedRuns).toBe(0);
    expect(await statusOf(pointer)).toBe('running');
  });

  test('a selector narrows the sweep to one deployment', async () => {
    const first = await deployment();
    const second = await deployment();
    const other = {
      ...source(second.runtimeRoot),
      identity: { ...IDENTITY, deploymentId: 'secondary' },
    };
    const result = await closeNodeAbandonedRuns({
      sources: [source(first.runtimeRoot), other],
      selector: 'example/secondary/production',
    });
    expect(result.inspectedDeployments).toBe(1);
    expect(await statusOf(first.pointer)).toBe('running');
    expect(await statusOf(second.pointer)).toBe('abandoned');
  });

  test('the sweep is a command the node installs, not one the engine hides', () => {
    const names = Object.values(NODE_COMMANDS).map((entry) => entry.command);
    expect(names).toContain('node-abandoned-runs');
    expect(names).toContain('node-observation-sources-read');
    /* Clearing a record changes the node, and belongs in no read allowlist. */
    expect(NODE_COMMANDS.abandonedRuns?.effect).toBe('mutate');
    expect(NODE_COMMANDS.observationSources?.effect).toBe('read');
  });

  test('the switch is a switch and takes no value', () => {
    expect(
      parseFixedNodeReleaseArguments(['--dry-run'], { '--dry-run': 'flag' }),
    ).toEqual({ '--dry-run': true });
    expect(
      parseFixedNodeReleaseArguments(['--deployment', 'a/b/c', '--dry-run'], {
        '--deployment': 'string',
        '--dry-run': 'flag',
      }),
    ).toEqual({ '--deployment': 'a/b/c', '--dry-run': true });
    /* Every other option keeps needing its value, and unknown ones are refused. */
    expect(() =>
      parseFixedNodeReleaseArguments(['--deployment'], { '--deployment': 'string' }),
    ).toThrow('Every option requires one value');
    expect(() => parseFixedNodeReleaseArguments(['--nope'], {})).toThrow(
      'Unsupported option',
    );
    expect(() =>
      parseFixedNodeReleaseArguments(['--dry-run', '--dry-run'], { '--dry-run': 'flag' }),
    ).toThrow('Duplicate option');
  });

  test('a measured zero is an answer, and a zero budget is still a typo', () => {
    /*
     * A stage that finished inside a millisecond took 0 ms, and the first
     * transition of a run is ordinal 0. Parsed as a count, both were refused —
     * so the fastest stages of a release were the ones whose transitions the
     * journal never recorded, while the release carried on none the wiser.
     */
    expect(
      parseFixedNodeReleaseArguments(['--duration-ms', '0'], {
        '--duration-ms': 'measured-integer',
      }),
    ).toEqual({ '--duration-ms': 0 });
    expect(() =>
      parseFixedNodeReleaseArguments(['--limit', '0'], { '--limit': 'integer' }),
    ).toThrow();
    /* Neither kind accepts a negative one, nor a number that is not one. */
    expect(() =>
      parseFixedNodeReleaseArguments(['--duration-ms', '-1'], {
        '--duration-ms': 'measured-integer',
      }),
    ).toThrow();
    expect(() =>
      parseFixedNodeReleaseArguments(['--duration-ms', '1.5'], {
        '--duration-ms': 'measured-integer',
      }),
    ).toThrow();
  });

  test('the sweep command passes the selector and the switch through', async () => {
    let seen: { selector?: string | null; dryRun?: boolean } = {};
    let printed = '';
    await runNodeAbandonedRuns({
      args: ['--deployment', 'example/primary/production', '--dry-run'],
      close: async (options) => {
        seen = options;
        return {
          schema: 'node-abandoned-runs/v1',
          dryRun: true,
          inspectedDeployments: 0,
          closedRuns: 0,
          deployments: [],
        };
      },
      write: (value) => {
        printed += value;
      },
    });
    expect(seen.selector).toBe('example/primary/production');
    expect(seen.dryRun).toBe(true);
    expect(JSON.parse(printed).schema).toBe('node-abandoned-runs/v1');
  });

  test('the node says which source holds each deployment, and that its topic is episodic', async () => {
    let printed = '';
    await runNodeObservationSourcesRead({
      args: [],
      read: async () => [
        { ...source('/srv/one'), membership: 'catalog', accepted: false },
        { ...source('/srv/two'), membership: 'checkpoint', accepted: true },
      ],
      profile: async () => ({
        nodeId: 'example-node',
        releaseLifecycleTopic: 'release.example.lifecycle',
      }),
      write: (value) => {
        printed += value;
      },
    });
    const answer = JSON.parse(printed);
    expect(answer.schema).toBe('node-observation-sources/v1');
    /*
     * How a reader learns each lane moved. A consumer asked whether
     * publications arrive on a topic or have to be asked for, and the answer
     * existed only in the source — so it lived in a conversation instead of in
     * what the consumer reads. A publication is written by a standalone command
     * with no bus to notify, and saying so is the point.
     */
    expect(answer.publications).toEqual({
      command: 'publication-runs-read',
      delivery: 'polled',
      detail:
        'a publication is recorded by a standalone command with no bus to notify; read it by cursor',
    });
    expect(answer.nodeId).toBe('example-node');
    /*
     * The half that had to be explained in conversation: a topic with no
     * traffic is the resting state, so a monitor can classify it without
     * asking whoever wrote the publisher.
     */
    expect(answer.topic).toEqual({
      name: 'release.example.lifecycle',
      kind: 'episodic',
      binding: { status: 'not-configured', adapter: null },
    });
    expect(answer.sources.map((one: { membership: string }) => one.membership)).toEqual([
      'catalog',
      'checkpoint',
    ]);
    /* `accepted: false` under a catalog membership is healthy, not a loss. */
    expect(answer.sources[0].accepted).toBe(false);
  });

  test('a node with no declared topic says so rather than inventing one', async () => {
    let printed = '';
    await runNodeObservationSourcesRead({
      args: [],
      read: async () => [],
      profile: async () => ({ nodeId: 'quiet-node' }),
      write: (value) => {
        printed += value;
      },
    });
    const answer = JSON.parse(printed);
    expect(answer.topic).toBe(null);
    expect(answer.sources).toEqual([]);
  });

  test('the read command takes no options', async () => {
    await expect(
      runNodeObservationSourcesRead({ args: ['--anything'], read: async () => [] }),
    ).rejects.toThrow('Unsupported option');
  });
});

test('an option value is refused with its name, a schema keeping its own words', () => {
  const refusal = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      if (error instanceof NodeCliUsageError) return error.message;
      throw error;
    }
    throw new Error('the option was accepted');
  };
  expect(refusal(() => nodeOption(z.string(), {}, '--project'))).toBe(
    '--project is required',
  );
  expect(refusal(() => nodeOption(z.enum(['a', 'b']), {}, '--stage'))).toBe(
    '--stage is required',
  );
  expect(
    refusal(() =>
      nodeOption(z.string({ error: 'kit-project-unnamed' }), {}, '--project'),
    ),
  ).toBe('--project: kit-project-unnamed');
  expect(refusal(() => nodeOption(z.uuid(), { '--run': 'x' }, '--run'))).toStartWith(
    '--run: ',
  );
  expect(nodeOption(z.string(), {}, '--from', '/srv')).toBe('/srv');
  expect(
    refusal(() => nodeJsonOption(z.object({ a: z.number() }), { '--doc': '{' }, '--doc')),
  ).toStartWith('--doc takes a JSON document: ');
  expect(
    refusal(() =>
      nodeJsonOption(z.object({ a: z.number() }), { '--doc': '{"a":"x"}' }, '--doc'),
    ),
  ).toStartWith('--doc.a: ');
  expect(
    nodeJsonOption(z.object({ a: z.number() }), { '--doc': '{"a":1}' }, '--doc'),
  ).toEqual({
    a: 1,
  });
});
