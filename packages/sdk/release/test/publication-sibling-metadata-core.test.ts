import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { NodeCliUsageError } from '../src/node/release/cli-arguments.ts';
import { runPublicationCandidate } from '../src/publication/candidate-cli.ts';
import { PublicationCandidateOutcomeSchema } from '../src/publication/candidate-contract.ts';
import {
  discoverPublicationCandidate,
  type PublicationRegistryReader,
} from '../src/publication/candidate-discovery.ts';
import {
  publicationCandidateIntentDigest,
  reconcilePublicationCandidate,
} from '../src/publication/candidate-observer.ts';
import { appendPublicationEvent } from '../src/publication/observation.ts';
import { producerNotDeclared } from '../src/release/content-contract.ts';
import {
  AGENT_ACTOR,
  CLI_RUN,
  createContentFixture,
  FOLD_RUN,
  githubDefinition,
  makeDeclaration,
  makeIntent,
  NPM_RUN_3,
  npmIdentity,
  publishedSnapshot,
  readRuns,
  TAG,
  VERSION,
} from './fixtures/publication-sibling-fixture.ts';

const tempRoot = temporaryRoots();

describe('publication coordination sibling metadata propagation', () => {
  test('github-release discovered while sibling npm run is still running inherits release metadata', async () => {
    const root = await tempRoot('devkit-sibling-discover-');
    const { sha, releaseContent } = await createContentFixture();
    const releaseIntent = makeIntent('Ship the declared release notes and fix.');

    await appendPublicationEvent({
      root,
      run: {
        identity: npmIdentity(),
        invocationId: NPM_RUN_3,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['gates', 'npm'],
        releaseContent,
        releaseIntent,
        actor: AGENT_ACTOR,
        attemptNumber: 3,
      },
      transition: {
        stage: 'gates',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: '2026-10-10T10:00:05.000Z',
      },
    });

    const def = githubDefinition();
    const registry: PublicationRegistryReader = {
      publishedReleases: async () => [{ tag: TAG, version: VERSION }],
      tagCommit: async () => sha,
    };

    const discovered = await discoverPublicationCandidate({
      root,
      definition: def,
      registry,
      now: new Date('2026-10-10T10:00:10.000Z'),
    });
    expect(discovered?.status).toBe('declared');
    if (discovered?.status !== 'declared') throw new Error('expected declared outcome');
    expect(discovered.checkpoint.declaration.releaseContent).toEqual(releaseContent);
    expect(discovered.checkpoint.declaration.releaseIntent).toEqual(releaseIntent);
    expect(discovered.checkpoint.declaration.actor).toEqual(AGENT_ACTOR);
    expect(discovered.checkpoint.declaration.attemptNumber).toBe(3);

    const verifiedAt = '2026-10-10T10:00:25.000Z';
    const reconciled = await reconcilePublicationCandidate({
      root,
      observerId: def.policy.id,
      observer: { observe: async () => publishedSnapshot(verifiedAt) },
      now: new Date(verifiedAt),
      ignoreSchedule: true,
    });
    expect(reconciled.status).toBe('observed');

    const runs = await readRuns(root);
    const npmRun = runs.find((run) => run.identity.registry === 'npm');
    const githubRun = runs.find((run) => run.identity.registry === 'github-release');
    expect(npmRun?.state).toBe('running');
    expect(githubRun?.state).toBe('verified');
    expect(githubRun?.releaseContent).toEqual(npmRun?.releaseContent);
    expect(githubRun?.releaseIntent).toEqual(npmRun?.releaseIntent);
    expect(githubRun?.actor).toEqual(npmRun?.actor);
    expect(githubRun?.attemptNumber).toBe(3);
  });

  test('runs-read preserves declared releaseContent and non-unknown actor against later unavailable or unknown transitions', async () => {
    const root = await tempRoot('devkit-sibling-fold-');
    const { sha, releaseContent } = await createContentFixture();
    const releaseIntent = makeIntent('Keep declared metadata across transitions.');

    await appendPublicationEvent({
      root,
      run: {
        identity: githubDefinition().identity,
        invocationId: FOLD_RUN,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['intent', 'ci', 'publish'],
        releaseContent,
        releaseIntent,
        actor: AGENT_ACTOR,
        attemptNumber: 2,
      },
      transition: {
        stage: 'ci',
        state: 'running',
        transitionOrdinal: 2,
        occurredAt: '2026-10-10T10:00:00.000Z',
      },
    });

    await appendPublicationEvent({
      root,
      run: {
        identity: githubDefinition().identity,
        invocationId: FOLD_RUN,
        sha,
        version: VERSION,
        tag: TAG,
        plannedStages: ['intent', 'ci', 'publish'],
        releaseContent: producerNotDeclared(),
        actor: { kind: 'unknown' },
      },
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 3,
        occurredAt: '2026-10-10T10:01:00.000Z',
      },
    });

    const runs = await readRuns(root);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.state).toBe('verified');
    expect(runs[0]?.releaseContent).toEqual(releaseContent);
    expect(runs[0]?.releaseIntent).toEqual(releaseIntent);
    expect(runs[0]?.actor).toEqual(AGENT_ACTOR);
    expect(runs[0]?.attemptNumber).toBe(2);
  });

  test('candidate CLI parses explicit --actor and --attempt-number and preserves historical intentDigest when omitted', async () => {
    const root = await tempRoot('devkit-sibling-cli-');
    const { sha, releaseContent } = await createContentFixture();
    const def = githubDefinition();

    const baseDeclaration = makeDeclaration(sha);
    expect(publicationCandidateIntentDigest(baseDeclaration)).toBe(
      canonicalDigest({
        observerId: baseDeclaration.observerId,
        identity: baseDeclaration.identity,
        invocationId: baseDeclaration.invocationId,
        sha: baseDeclaration.sha,
        version: baseDeclaration.version,
        tag: baseDeclaration.tag,
        policy: baseDeclaration.policy,
      }),
    );

    const lines: string[] = [];
    const code = await runPublicationCandidate({
      root,
      observers: [def],
      now: new Date('2026-10-10T10:00:00.000Z'),
      write: (line) => lines.push(line),
      args: [
        'declare',
        '--observer',
        def.policy.id,
        '--version',
        VERSION,
        '--tag',
        TAG,
        '--sha',
        sha,
        '--run',
        CLI_RUN,
        '--release-content',
        JSON.stringify(releaseContent),
        '--actor',
        'harness=AgentRuntime,model=Model Alpha,address=dev:session/01,title=Release Coordinator',
        '--attempt-number',
        '4',
      ],
    });
    expect(code).toBe(0);
    const outcome = PublicationCandidateOutcomeSchema.parse(JSON.parse(lines.join('')));
    expect(outcome.status).toBe('declared');
    if (outcome.status !== 'declared') throw new Error('expected declared outcome');
    expect(outcome.checkpoint.declaration.actor).toEqual(AGENT_ACTOR);
    expect(outcome.checkpoint.declaration.attemptNumber).toBe(4);

    const runs = await readRuns(root);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.actor).toEqual(AGENT_ACTOR);
    expect(runs[0]?.attemptNumber).toBe(4);

    await expect(
      runPublicationCandidate({
        root,
        observers: [def],
        args: [
          'declare',
          '--observer',
          def.policy.id,
          '--version',
          VERSION,
          '--tag',
          TAG,
          '--sha',
          sha,
          '--run',
          CLI_RUN,
          '--attempt-number',
          '0',
        ],
      }),
    ).rejects.toBeInstanceOf(NodeCliUsageError);

    await expect(
      runPublicationCandidate({
        root,
        observers: [def],
        args: [
          'declare',
          '--observer',
          def.policy.id,
          '--version',
          VERSION,
          '--tag',
          TAG,
          '--sha',
          sha,
          '--run',
          CLI_RUN,
          '--actor',
          'not-a-valid-actor',
        ],
      }),
    ).rejects.toBeInstanceOf(NodeCliUsageError);
  });
});
