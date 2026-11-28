import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseRequirementSchema } from '../../quality/src/release-requirements.ts';
import { resolveReleaseRequirements } from '../../quality/src/task-result-resolver.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import { sealReleaseIntentDeclaration } from '../src/release/intent-evidence.ts';
import { readTaskResultPublicationPage } from '../src/task-result/task-result-journal.ts';

const tempRoot = temporaryRoots();

const RESOLVED_ID = 'aac8b1ce-09b3-4a77-b2f3-c4a84d894aa6';
const OPEN_ID = '11111111-2222-4333-8444-555555555555';
const SHA = 'a'.repeat(40);
const SNAPSHOT_SHA = 'b'.repeat(64);
const NOW = '2026-11-28T02:00:00.000Z';

const identity: PublicationRunDeclaration['identity'] = {
  schemaVersion: 1,
  kind: 'publication',
  projectId: 'example-kit',
  registry: 'npm',
  packageName: 'example-kit',
};

const releaseIntent = sealReleaseIntentDeclaration({
  schemaVersion: 2,
  purpose: { status: 'declared', text: 'Ship verified work items' },
  workItems: {
    status: 'declared',
    items: [
      {
        projectId: 'example-kit',
        repositoryId: 'example-org/example-kit-dev',
        workItemId: RESOLVED_ID,
        snapshot: {
          revision: `blob:${SHA}`,
          sha256: SNAPSHOT_SHA,
          lifecycle: 'resolved',
          capturedAt: NOW,
        },
        locator: 'docs/backlog/done/2026-11-28-shipped-feature.md',
      },
      {
        projectId: 'example-kit',
        repositoryId: 'example-org/example-kit-dev',
        workItemId: OPEN_ID,
        snapshot: {
          revision: `blob:${SHA}`,
          sha256: SNAPSHOT_SHA,
          lifecycle: 'open',
          capturedAt: NOW,
        },
        locator: 'docs/backlog/planned/2026-11-28-still-open.md',
      },
    ],
  },
  workItemTransitions: { status: 'unknown', reason: 'not-declared' },
  provenance: { kind: 'human-authored', declaredAt: NOW },
});

test('terminal verified publications project only resolved releaseIntent workItems and lift requires: work-item', async () => {
  const root = await tempRoot('task-result-work-items-');
  const run = {
    identity,
    invocationId: '33333333-4444-4555-8666-777777777777',
    sha: SHA,
    version: '1.2.0',
    tag: 'v1.2.0',
    plannedStages: ['publish', 'verify'],
    releaseIntent,
  };
  await appendPublicationEvent({
    root,
    run,
    transition: {
      stage: 'publish',
      state: 'running',
      transitionOrdinal: 1,
      occurredAt: NOW,
    },
  });

  const beforeVerified = await readTaskResultPublicationPage({ root });
  expect(beforeVerified).toMatchObject({ status: 'ok', publications: [] });

  await appendPublicationEvent({
    root,
    run,
    transition: {
      stage: 'verify',
      state: 'verified',
      transitionOrdinal: 2,
      occurredAt: '2026-11-28T02:01:00.000Z',
    },
  });

  const page = await readTaskResultPublicationPage({ root });
  expect(page.status).toBe('ok');
  if (page.status !== 'ok') return;
  expect(page.publications).toHaveLength(1);
  expect(page.publications[0]?.workItems).toEqual([
    { kind: 'work-item', id: RESOLVED_ID },
    {
      kind: 'task-address',
      address: 'example-org/example-kit-dev:2026-11-28-shipped-feature.md',
    },
  ]);

  const resolvedReq = ReleaseRequirementSchema.parse({
    task: 'example-org/example-kit-dev:2026-11-28-shipped-feature.md',
    project: 'example-kit',
    registry: 'npm',
    package: 'example-kit',
    requires: 'work-item',
    workItem: { kind: 'work-item', id: RESOLVED_ID },
  });
  const openReq = ReleaseRequirementSchema.parse({
    task: 'example-org/example-kit-dev:2026-11-28-still-open.md',
    project: 'example-kit',
    registry: 'npm',
    package: 'example-kit',
    requires: 'work-item',
    workItem: { kind: 'work-item', id: OPEN_ID },
  });
  const resolution = await resolveReleaseRequirements({
    requirements: [resolvedReq, openReq],
    readPage: async ({ cursor, limit }) =>
      readTaskResultPublicationPage({ root, cursor, limit }),
  });
  expect(resolution.results.map((entry) => entry.status)).toEqual([
    'satisfied',
    'waiting',
  ]);
});
