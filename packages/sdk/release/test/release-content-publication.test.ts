import { expect, test } from 'bun:test';
import { canonicalDigest } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ConductedPublication,
  conductPublication,
  publicationObserveArgv,
} from '../src/publication/conductor.ts';
import { ReleasePublicationEventSchema } from '../src/publication/observation-contract.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import { runPublicationRunsRead } from '../src/publication/runs-read-cli.ts';
import { readDeclaredReleaseContent } from '../src/release/content.ts';
import { ReleaseContentSchema } from '../src/release/content-contract.ts';
import { sealReleaseIntentDeclaration } from '../src/release/intent-evidence.ts';
import { initializeReleaseContentFixture } from './fixtures/release-content.ts';

const temporary = temporaryRoots();

test('package conductor carries committed content and sealed task composition through the native writer and reader', async () => {
  const repositoryRoot = await temporary('release-content-publisher-');
  const root = await temporary('release-content-journal-');
  const sha = await initializeReleaseContentFixture(repositoryRoot);
  const releaseContent = await readDeclaredReleaseContent({ repositoryRoot, sha });
  const releaseIntent = sealReleaseIntentDeclaration({
    schemaVersion: 2,
    purpose: { status: 'declared', text: 'Publish the owned release units.' },
    workItems: { status: 'none' },
    workItemTransitions: { status: 'unknown', reason: 'not-declared' },
    provenance: { kind: 'human-authored', declaredAt: '2026-10-08T03:00:00.000Z' },
  });
  const publication: ConductedPublication = {
    identity: { projectId: 'fixture', registry: 'registry', packageName: 'widget' },
    id: crypto.randomUUID(),
    sha,
    version: '1.2.3',
    stages: ['ci', 'publish'],
    publishStage: 'publish',
    ciUrl: null,
    releaseUrl: null,
    repositoryRoot,
    releaseIntent,
  };
  const outcome = await conductPublication({
    publication,
    stages: ['ci', 'publish'].map((name) => ({ name, run: async () => {} })),
    report: () => {},
    journal: async (run, transition) => {
      await runPublicationObserve({
        args: publicationObserveArgv(run, transition).slice(1),
        root,
        write: () => {},
      });
      return null;
    },
  });
  expect(outcome.state).toBe('verified');
  let page: unknown;
  expect(
    await runPublicationRunsRead({
      root,
      args: ['--version', '1.2.3'],
      write: (bytes) => {
        page = JSON.parse(bytes);
      },
    }),
  ).toBe(0);
  expect(page).toMatchObject({
    status: 'ok',
    complete: true,
    runs: [{ sha, state: 'verified', releaseContent, releaseIntent }],
  });
  const mutated = ReleaseContentSchema.parse({ ...releaseContent, sha: 'f'.repeat(40) });
  let stages = 0;
  await expect(
    conductPublication({
      publication: { ...publication, releaseContent: mutated },
      stages: publication.stages.map((name) => ({
        name,
        run: async () => {
          stages++;
        },
      })),
      journal: async () => null,
      report: () => {},
    }),
  ).rejects.toThrow('release-content-identity-mismatch');
  expect(stages).toBe(0);
  const base = {
    eventType: 'release.publication/v1',
    eventId: `release-publication-${canonicalDigest({ test: 'foreign-content' })}`,
    sha: 'f'.repeat(40),
    invocationId: publication.id,
    attemptId: null,
    occurredAt: '2026-10-08T03:00:00.000Z',
    observation: { ...publication.identity, schemaVersion: 1, kind: 'publication' },
    payload: {
      schemaVersion: 1,
      version: publication.version,
      tag: null,
      plannedStages: ['publish'],
      stage: 'publish',
      state: 'verified',
      transitionOrdinal: 1,
      evidence: { ci: null, release: null },
      releaseContent,
    },
  };
  expect(ReleasePublicationEventSchema.safeParse(base).success).toBe(false);
});
