import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  ReleaseObservationIdentitySchema,
  ReleasePublicationIdentitySchema,
  ReleaseRunIdentitySchema,
} from '../src/contract/observation.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
  type PublicationTransition,
  publicationEventId,
} from '../src/publication/observation.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import {
  describePublicationRun,
  projectPublicationEventsFromTransaction,
} from '../src/publication/projection.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';
import { runPublicationRunsRead } from '../src/publication/runs-read-cli.ts';

/**
 * The half of the fleet the ledger could not see.
 *
 * The owner asks one question — what went out and when — and got an answer only
 * about projects that deploy. A library going to a registry appeared nowhere,
 * and neither did this project's own releases.
 *
 * The cause is vocabulary. Measured on a real publication run of a consumer
 * library: seven steps, and **not one of them changes a running system**. There
 * is no `migrate`, no `activate`, no runtime root and no host; failing before
 * the registry accepts the package leaves no trace outside, and failing after
 * cannot be undone at all, because a published version is replaced rather than
 * withdrawn.
 */
const tempRoot = temporaryRoots();
const SHA = 'a'.repeat(40);
const RUN = '30000000-0000-4000-8000-000000000003';
const STAGES = ['gate', 'commit', 'push', 'certify', 'tag', 'publish', 'attest'];

async function journal(): Promise<string> {
  const root = await tempRoot('devkit-publication-');
  return root;
}

function library(): PublicationRunDeclaration {
  return {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-library',
      registry: 'npm',
      packageName: 'example-library',
    },
    invocationId: RUN,
    sha: SHA,
    version: '0.66.1',
    tag: 'v0.66.1',
    plannedStages: [...STAGES],
  };
}

describe('a publication has coordinates a deployment does not', () => {
  /**
   * The triplet presupposes a place something was put. A publication has none:
   * `deploymentId: 'npm'` would type-check and read as a deployment to a
   * machine called npm, which is the lie the distinction exists to remove.
   */
  test('a publication identity is not a deployment identity with different words', () => {
    const publication = ReleasePublicationIdentitySchema.parse(library().identity);

    expect('kind' in publication).toBe(true);
    expect(ReleaseObservationIdentitySchema.safeParse(library().identity).success).toBe(
      false,
    );
  });

  /* Every record already on disk was written without a discriminant. */
  test('a historical deployment identity still means exactly what it meant', () => {
    const historical = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: 'example-shop',
      deploymentId: 'primary',
      environment: 'production',
    });

    const parsed = ReleaseRunIdentitySchema.parse(historical);

    expect('kind' in parsed).toBe(false);
    expect(parsed).toEqual(historical);
  });

  test('a registry is named the way the registry names itself', () => {
    expect(() =>
      ReleasePublicationIdentitySchema.parse({
        ...library().identity,
        registry: 'NPM Registry',
      }),
    ).toThrow();
  });
});

describe('a publication run reaches the ledger', () => {
  test('the transitions fold back into one run with its stages', async () => {
    const root = await journal();
    for (const [index, stage] of STAGES.entries()) {
      await appendPublicationEvent({
        root,
        run: library(),
        transition: {
          stage,
          state: index === STAGES.length - 1 ? 'verified' : 'running',
          transitionOrdinal: index + 1,
          occurredAt: `2026-08-26T09:0${index}:00.000Z`,
          durationMs: 1_000 * (index + 1),
        },
      });
    }

    const page = await readPublicationRuns({ root });

    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('Expected a readable page');
    expect(page.runs).toHaveLength(1);
    const run = page.runs[0];
    if (!run) throw new Error('Expected one folded run');
    expect(run.state).toBe('verified');
    expect(run.stages.map((entry) => entry.stage)).toEqual(STAGES);
    expect(run.version).toBe('0.66.1');
    expect(run.tag).toBe('v0.66.1');
    /* 1+2+3+4+5+6+7 seconds, because every stage was measured. */
    expect(run.durationMs).toBe(28_000);
    expect(describePublicationRun(run)).toContain('example-library@0.66.1 → npm');
  });

  test('a publication that stopped is visible as stopped, at the stage it stopped at', async () => {
    const root = await journal();
    await appendPublicationEvent({
      root,
      run: library(),
      transition: {
        stage: 'certify',
        state: 'failed',
        transitionOrdinal: 4,
        occurredAt: '2026-08-26T09:00:00.000Z',
      },
    });

    const page = await readPublicationRuns({ root });

    if (page.status !== 'ok') throw new Error('Expected a readable page');
    const run = page.runs[0];
    if (!run) throw new Error('Expected one folded run');
    expect(run.state).toBe('failed');
    expect(run.stage).toBe('certify');
    expect(describePublicationRun(run)).toContain('failed at certify');
  });

  /**
   * A partial sum presented as the run's duration looks like an answer and is
   * one only when every stage happened to be instrumented. Two of the seven
   * steps in the measured run are not instrumented today.
   */
  test('a run with an unmeasured stage reports no total rather than a partial one', async () => {
    const root = await journal();
    await appendPublicationEvent({
      root,
      run: library(),
      transition: {
        stage: 'gate',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-08-26T09:00:00.000Z',
      },
    });
    await appendPublicationEvent({
      root,
      run: library(),
      transition: {
        stage: 'certify',
        state: 'verified',
        transitionOrdinal: 4,
        occurredAt: '2026-08-26T09:03:00.000Z',
        durationMs: 156_000,
      },
    });

    const page = await readPublicationRuns({ root });

    if (page.status !== 'ok') throw new Error('Expected a readable page');
    expect(page.runs[0]?.durationMs).toBe(null);
  });

  /* A shell step that retries says the same thing twice and appends once. */
  test('the same transition twice is the same transition', async () => {
    const root = await journal();
    const transition: PublicationTransition = {
      stage: 'publish',
      state: 'verified',
      transitionOrdinal: 6,
      occurredAt: '2026-08-26T09:05:00.000Z',
    };

    await appendPublicationEvent({ root, run: library(), transition });
    await appendPublicationEvent({
      root,
      run: library(),
      /* Observed a second later; the transition is the same one. */
      transition: { ...transition, occurredAt: '2026-08-26T09:05:01.000Z' },
    });

    const page = await readPublicationRuns({ root });
    if (page.status !== 'ok') throw new Error('Expected a readable page');
    expect(page.runs[0]?.stages).toHaveLength(1);
    expect(publicationEventId({ ...transition, invocationId: RUN })).toBe(
      publicationEventId({ ...transition, invocationId: RUN }),
    );
  });

  /* A run cannot be in a step it never declared: the ledger would render it. */
  test('a stage outside the declared list is refused', async () => {
    const root = await journal();

    await expect(
      appendPublicationEvent({
        root,
        run: library(),
        transition: {
          stage: 'activate',
          state: 'running',
          transitionOrdinal: 1,
          occurredAt: '2026-08-26T09:00:00.000Z',
        },
      }),
    ).rejects.toThrow();
  });

  /**
   * The journal is one page for both kinds. A second lane would be a second
   * thing to keep in step, and the owner's question does not have two halves.
   */
  test('a deployment and a publication share one journal and one cursor', async () => {
    const root = await journal();
    await appendObservationEvent(root, {
      eventId: 'deployment-1',
      eventType: 'release.lifecycle/v1',
      occurredAt: '2026-08-26T09:00:00.000Z',
      observation: {
        schemaVersion: 1,
        projectId: 'example-shop',
        deploymentId: 'primary',
        environment: 'production',
      },
      invocationId: '40000000-0000-4000-8000-000000000004',
      attemptId: null,
      sha: SHA,
      payload: {},
    });
    const second = await appendPublicationEvent({
      root,
      run: library(),
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 6,
        occurredAt: '2026-08-26T09:05:00.000Z',
      },
    });

    expect(second.cursor).toBe('v1-00000000000000000002');
    const page = await readPublicationRuns({ root });
    if (page.status !== 'ok') throw new Error('Expected a readable page');
    /* The deployment is in the journal and is not a publication run. */
    expect(page.runs).toHaveLength(1);
  });

  test('a newer verified publication automatically supersedes earlier unclosed running attempts for the same target', async () => {
    const root = await journal();
    const staleId = '30000000-0000-4000-8000-000000000010';
    const otherRegistryId = '30000000-0000-4000-8000-000000000011';
    const verifiedId = '30000000-0000-4000-8000-000000000012';
    const oldSha = 'b'.repeat(40);
    const newSha = 'c'.repeat(40);

    await appendPublicationEvent({
      root,
      run: {
        ...library(),
        invocationId: staleId,
        sha: oldSha,
        version: '0.66.0',
        tag: 'v0.66.0',
      },
      transition: {
        stage: 'certify',
        state: 'running',
        transitionOrdinal: 4,
        occurredAt: '2026-08-26T08:00:00.000Z',
      },
    });
    await appendPublicationEvent({
      root,
      run: {
        ...library(),
        identity: { ...library().identity, registry: 'github-release' },
        invocationId: otherRegistryId,
        sha: oldSha,
        version: '0.66.0',
        tag: 'v0.66.0',
      },
      transition: {
        stage: 'certify',
        state: 'running',
        transitionOrdinal: 4,
        occurredAt: '2026-08-26T08:01:00.000Z',
      },
    });

    const verifiedTransition: PublicationTransition = {
      stage: 'attest',
      state: 'verified',
      transitionOrdinal: 7,
      occurredAt: '2026-08-26T09:00:00.000Z',
    };
    const verifiedRun = {
      ...library(),
      invocationId: verifiedId,
      sha: newSha,
      version: '0.66.1',
      tag: 'v0.66.1',
    };
    await appendPublicationEvent({
      root,
      run: verifiedRun,
      transition: verifiedTransition,
    });
    /* Retrying the verified append is idempotent and appends no duplicate superseded event. */
    await appendPublicationEvent({
      root,
      run: verifiedRun,
      transition: { ...verifiedTransition, occurredAt: '2026-08-26T09:00:05.000Z' },
    });

    const page = await readPublicationRuns({ root });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('Expected a readable page');
    const byId = new Map(page.runs.map((run) => [run.invocationId, run]));
    expect(byId.get(verifiedId)?.state).toBe('verified');
    expect(byId.get(staleId)?.state).toBe('superseded');
    expect(byId.get(staleId)?.stage).toBe('certify');
    expect(byId.get(staleId)?.stages).toHaveLength(2);
    expect(byId.get(staleId)?.stages[1]?.detail).toContain('0.66.1');
    /* Different registry is untouched. */
    expect(byId.get(otherRegistryId)?.state).toBe('running');
  });

  test('paged folding preserves distinct registries that share one invocationId', async () => {
    const root = await journal();
    const sharedId = '30000000-0000-4000-8000-000000000020';
    const ghRun: PublicationRunDeclaration = {
      ...library(),
      identity: { ...library().identity, registry: 'github-release' },
      invocationId: sharedId,
      plannedStages: ['intent', 'publish'],
    };
    const npmRun: PublicationRunDeclaration = {
      ...library(),
      identity: { ...library().identity, registry: 'npm' },
      invocationId: sharedId,
      plannedStages: ['verify', 'publish'],
    };

    /* Record 1: github-release running (ends page 1 when limit=1). */
    await appendPublicationEvent({
      root,
      run: ghRun,
      transition: {
        stage: 'intent',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-08-26T10:00:00.000Z',
      },
    });
    /* Records 2-3: both registries finish verified on page 2. */
    await appendPublicationEvent({
      root,
      run: ghRun,
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 2,
        transitionKey: 'github-release-published',
        occurredAt: '2026-08-26T10:01:00.000Z',
      },
    });
    await appendPublicationEvent({
      root,
      run: npmRun,
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 2,
        occurredAt: '2026-08-26T10:02:00.000Z',
      },
    });

    const page1 = await readPublicationRuns({ root, cursor: null, limit: 1 });
    expect(page1.status).toBe('ok');
    if (page1.status !== 'ok') throw new Error('Expected page 1');
    expect(page1.runs).toHaveLength(1);
    expect(page1.runs[0]?.identity.registry).toBe('github-release');
    expect(page1.runs[0]?.state).toBe('running');

    const page2 = await readPublicationRuns({
      root,
      cursor: page1.nextCursor,
      limit: 10,
    });
    expect(page2.status).toBe('ok');
    if (page2.status !== 'ok') throw new Error('Expected page 2');
    const byRegistry = new Map(page2.runs.map((run) => [run.identity.registry, run]));
    expect(byRegistry.get('github-release')?.state).toBe('verified');
    expect(byRegistry.get('npm')?.state).toBe('verified');
  });
});

/**
 * A tool cannot ask its consumers to publish their runs somewhere it does not
 * publish its own. The canonical transaction has recorded nine stages with
 * timestamps since the day it was written, in a lane the ledger never read.
 */
describe('this project puts its own releases on the same page', () => {
  test('the canonical transaction projects into publication events', () => {
    const planned = [
      'candidate-sealed',
      'gates-running',
      'gates-passed',
      'tagged',
      'origin-staged',
      'version-published',
      'channel-promoted',
      'origin-verified',
      'release-verified',
    ];

    const events = projectPublicationEventsFromTransaction({
      identity: {
        schemaVersion: 1,
        kind: 'publication',
        projectId: 'example-project',
        registry: 'internal-origin',
        packageName: 'suite',
      },
      events: [
        {
          invocationId: RUN,
          version: '0.50.0',
          candidateSha: SHA,
          stage: 'gates-running',
          occurredAt: '2026-08-26T08:00:00.000Z',
          plannedStages: planned,
          terminalOutcome: null,
        },
        {
          invocationId: RUN,
          version: '0.50.0',
          candidateSha: SHA,
          stage: 'release-verified',
          occurredAt: '2026-08-26T08:05:00.000Z',
          plannedStages: planned,
          terminalOutcome: 'release-verified',
        },
      ],
    });

    expect(events[0]?.payload.state).toBe('running');
    expect(events[0]?.payload.transitionOrdinal).toBe(2);
    expect(events[1]?.payload.state).toBe('verified');
    expect(events[1]?.payload.tag).toBe('v0.50.0');
    /* Not a registry it does not use. */
    expect(events[1]?.observation.registry).toBe('internal-origin');
  });

  test('a transaction that failed projects as failed, not as still running', () => {
    const events = projectPublicationEventsFromTransaction({
      identity: {
        schemaVersion: 1,
        kind: 'publication',
        projectId: 'example-project',
        registry: 'internal-origin',
        packageName: 'suite',
      },
      events: [
        {
          invocationId: RUN,
          version: '0.50.0',
          candidateSha: SHA,
          stage: 'gates-running',
          occurredAt: '2026-08-26T08:00:00.000Z',
          plannedStages: ['candidate-sealed', 'gates-running'],
          terminalOutcome: 'failed',
        },
      ],
    });

    expect(events[0]?.payload.state).toBe('failed');
  });
});

describe('the entry point a pipeline calls', () => {
  test('one transition per call, and the position comes from the declared list', async () => {
    const root = await journal();
    let printed = '';

    await runPublicationObserve({
      args: [
        '--root',
        root,
        '--project',
        'example-library',
        '--registry',
        'npm',
        '--package',
        'example-library',
        '--version',
        '0.66.1',
        '--tag',
        'v0.66.1',
        '--sha',
        SHA,
        '--run',
        RUN,
        '--stages',
        STAGES.join(','),
        '--stage',
        'certify',
        '--state',
        'running',
        '--duration-ms',
        '156000',
        '--ci-url',
        'https://example.invalid/runs/1',
      ],
      write: (value) => {
        printed = value;
      },
    });

    expect(JSON.parse(printed).cursor).toBe('v1-00000000000000000001');
    const page = await readPublicationRuns({ root });
    if (page.status !== 'ok') throw new Error('Expected a readable page');
    /* Fourth of the seven declared, without the caller keeping a counter. */
    expect(page.runs[0]?.stages[0]?.stage).toBe('certify');
    expect(page.runs[0]?.evidence.ci).toBe('https://example.invalid/runs/1');
  });

  /**
   * A remote reader is authorized command by command. The reader lived behind
   * the writer's `--read` switch, so the only way to authorize looking at the
   * ledger was to hand out the ability to write it — which means it is never
   * authorized, and a run that nobody can see is the same as a run that was
   * never recorded.
   */
  test('reading the ledger is a separate command with no way to write', async () => {
    const root = await journal();
    let printed = '';

    await runPublicationRunsRead({
      args: ['--root', root, '--format', 'human'],
      write: (value) => {
        printed = value;
      },
    });

    /* An empty ledger says what would fill it rather than nothing at all. */
    expect(printed).toContain('no publication runs recorded');
    /* And the writer no longer answers a read at all. */
    await expect(
      runPublicationObserve({
        args: ['--root', root, '--format', 'human'],
        write: () => undefined,
      }),
    ).rejects.toThrow();
  });

  test('a recorded run reads back through the reader', async () => {
    const root = await journal();
    await appendPublicationEvent({
      root,
      run: library(),
      transition: {
        stage: 'attest',
        state: 'verified',
        transitionOrdinal: 7,
        occurredAt: '2026-08-26T09:06:00.000Z',
      },
    });
    let printed = '';

    await runPublicationRunsRead({
      args: ['--root', root, '--format', 'human'],
      write: (value) => {
        printed = value;
      },
    });

    expect(printed).toContain('example-library@0.66.1 → npm');
  });

  test('a run without an identity for the run is refused, never invented', async () => {
    const root = await journal();

    await expect(
      runPublicationObserve({
        args: [
          '--root',
          root,
          '--project',
          'example-library',
          '--registry',
          'npm',
          '--package',
          'example-library',
          '--version',
          '0.66.1',
          '--sha',
          SHA,
          '--stages',
          STAGES.join(','),
          '--stage',
          'gate',
          '--state',
          'running',
        ],
        write: () => undefined,
      }),
    ).rejects.toThrow();
  });
});
