import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import { PUBLICATION_STAGE_DETAIL_MAX } from '../src/publication/observation-contract.ts';
import { publicationFailureDetail } from '../src/publication/projection.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const tempRoot = temporaryRoots();

const GATE_FAILURE = `bun exited 1: … 5084 pass
2 tests failed:
(fail) self accountability > concurrent verifiers serialise onto one gate execution [98.80ms]
(fail) project runs are owner sessions > relaunch replaces the exact session [20830.08ms]
error: script "gates" exited with code 1`;

/*
 * A failed publication used to reach its readers as a stage and a state; the reason stayed in a
 * file on the publishing host, and every failed attempt had to be explained by asking its owner.
 */
test('a failed run names the command and the tests that failed; another refusal its first line', () => {
  expect(publicationFailureDetail(GATE_FAILURE)).toBe(
    'bun exited 1: 2 failed test(s): self accountability > concurrent verifiers serialise onto one gate execution; project runs are owner sessions > relaunch replaces the exact session',
  );
  expect(
    publicationFailureDetail(
      'release-headroom-insufficient: this machine cannot hold the release — memory: 5.58 GiB\nmore',
    ),
  ).toBe(
    'release-headroom-insufficient: this machine cannot hold the release — memory: 5.58 GiB',
  );
  const long = publicationFailureDetail(
    `bun exited 1:\n${Array.from({ length: 40 }, (_, index) => `(fail) test number ${index} with a long name`).join('\n')}`,
  );
  expect(long.length).toBe(PUBLICATION_STAGE_DETAIL_MAX);
  expect(long.endsWith('…')).toBe(true);
});

test('the reader folds the failed stage with its detail into the run', async () => {
  const root = await tempRoot('failed-publication-');
  const run: PublicationRunDeclaration = {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-suite',
      registry: 'internal-origin',
      packageName: 'suite',
    },
    invocationId: crypto.randomUUID(),
    sha: 'a'.repeat(40),
    version: '1.2.0',
    tag: 'v1.2.0',
    plannedStages: ['candidate-sealed', 'gates-running', 'release-verified'],
  };
  await appendPublicationEvent({
    root,
    run,
    transition: {
      stage: 'gates-running',
      state: 'running',
      transitionOrdinal: 2,
      occurredAt: '2026-10-06T14:00:00.000Z',
    },
  });
  await appendPublicationEvent({
    root,
    run,
    transition: {
      stage: 'gates-running',
      state: 'failed',
      transitionOrdinal: 2,
      occurredAt: '2026-10-06T14:06:00.000Z',
      detail: publicationFailureDetail(GATE_FAILURE),
    },
  });
  const page = await readPublicationRuns({ root });
  if (page.status !== 'ok') throw new Error(`unexpected page ${page.status}`);
  const [read] = page.runs;
  expect(read?.state).toBe('failed');
  expect(read?.stages.map((stage) => stage.detail ?? null)).toEqual([
    null,
    publicationFailureDetail(GATE_FAILURE),
  ]);
});
