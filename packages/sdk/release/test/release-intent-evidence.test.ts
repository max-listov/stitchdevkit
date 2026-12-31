import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import {
  bindReleaseIntentEvidence,
  ReleaseIntentDeclarationBodySchema,
  ReleaseIntentDeclarationSchema,
  ReleaseIntentEvidenceSchema,
  ReleaseWorkItemTransitionEvidenceSchema,
  sealReleaseIntentDeclaration,
  sealReleaseWorkItemTransition,
} from '../src/release/intent-evidence.ts';

const SHA = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);
const INVOCATION_A = '10000000-0000-4000-8000-000000000001';
const INVOCATION_B = '10000000-0000-4000-8000-000000000002';
const PREDECESSOR = computeReleaseIdentity({
  sha: SHA,
  buildInputFingerprints: { catalog: '1'.repeat(64) },
});
const CURRENT = computeReleaseIdentity({
  sha: SHA,
  buildInputFingerprints: { catalog: '2'.repeat(64) },
});

function transition(input: {
  kind: 'created' | 'resolved';
  occurredAt: string;
  locator?: string;
  revision?: string;
}) {
  return sealReleaseWorkItemTransition({
    projectId: 'sample-project',
    repositoryId: 'example/repository',
    workItemId: 'work-item-7',
    kind: input.kind,
    occurredAt: input.occurredAt,
    snapshot: {
      revision: input.revision ?? SHA,
      sha256: DIGEST,
    },
    ...(input.locator ? { locator: input.locator } : {}),
    provenance: { kind: 'producer-authored', sourceId: 'work-tracker' },
  });
}

function declaration(locator = 'docs/backlog/inbox/work-item.md') {
  return sealReleaseIntentDeclaration({
    schemaVersion: 2,
    purpose: { status: 'declared', text: 'Publish exact evidence' },
    workItems: {
      status: 'declared',
      items: [
        {
          projectId: 'sample-project',
          repositoryId: 'example/repository',
          workItemId: 'work-item-7',
          snapshot: {
            revision: SHA,
            sha256: DIGEST,
            lifecycle: 'resolved',
            capturedAt: '2026-08-27T21:00:00.000Z',
          },
          locator,
          components: ['backend'],
          processes: ['api'],
        },
      ],
    },
    provenance: {
      kind: 'human-authored',
      declaredAt: '2026-08-27T21:01:00.000Z',
    },
    workItemTransitions: {
      status: 'complete',
      interval: {
        epochId: 'release-epoch-7',
        predecessor: PREDECESSOR,
        current: CURRENT,
        startedAt: '2026-08-27T20:00:00.000Z',
        endedAt: '2026-08-27T22:00:00.000Z',
      },
      transitions: [
        transition({ kind: 'resolved', occurredAt: '2026-08-27T21:00:00.000Z' }),
      ],
    },
  });
}

describe('release intent and work item evidence', () => {
  test('separates resolved work from delivery and preserves partial associations', () => {
    const evidence = bindReleaseIntentEvidence({
      declaration: declaration(),
      relation: 'intended',
      invocationId: INVOCATION_A,
      attemptId: '20000000-0000-4000-8000-000000000001',
      sha: SHA,
      changeSetDigest: DIGEST,
    });
    expect(evidence).toMatchObject({
      status: 'bound',
      declaration: {
        workItems: {
          items: [{ snapshot: { lifecycle: 'resolved' }, components: ['backend'] }],
        },
      },
      delivery: { relation: 'intended' },
    });
  });

  test('keeps repeated releases of one SHA as separate invocations', () => {
    const shared = {
      declaration: declaration(),
      sha: SHA,
      changeSetDigest: DIGEST,
    };
    const first = bindReleaseIntentEvidence({
      ...shared,
      relation: 'delivered',
      invocationId: INVOCATION_A,
      attemptId: '20000000-0000-4000-8000-000000000001',
    });
    const second = bindReleaseIntentEvidence({
      ...shared,
      relation: 'delivered',
      invocationId: INVOCATION_B,
      attemptId: '20000000-0000-4000-8000-000000000002',
    });
    expect(first).not.toEqual(second);
    const parsed = ReleaseIntentEvidenceSchema.parse(second);
    if (parsed.status !== 'bound') throw new Error('bound evidence expected');
    expect(parsed.delivery.invocationId).toBe(INVOCATION_B);
  });

  test('uses stable work identity and snapshot rather than a lifecycle locator', () => {
    const before = declaration('docs/backlog/inbox/work-item.md');
    const after = declaration('docs/backlog/done/work-item.md');
    if (before.workItems.status !== 'declared' || after.workItems.status !== 'declared') {
      throw new Error('work item fixtures must be declared');
    }
    const identity = (item: (typeof before.workItems.items)[number]) => ({
      projectId: item.projectId,
      repositoryId: item.repositoryId,
      workItemId: item.workItemId,
      snapshot: item.snapshot,
    });
    const beforeItem = before.workItems.items[0];
    const afterItem = after.workItems.items[0];
    if (!beforeItem || !afterItem) throw new Error('work item fixtures are empty');
    expect(identity(beforeItem)).toEqual(identity(afterItem));
    expect(beforeItem.locator).not.toBe(afterItem.locator);
  });

  test('distinguishes no links from missing evidence and rejects a missing snapshot', () => {
    const none = sealReleaseIntentDeclaration({
      schemaVersion: 2,
      purpose: { status: 'not-provided' },
      workItems: { status: 'none' },
      provenance: {
        kind: 'human-authored',
        declaredAt: '2026-08-27T21:01:00.000Z',
      },
      workItemTransitions: { status: 'unknown', reason: 'not-declared' },
    });
    expect(none.workItems.status).toBe('none');
    expect(
      bindReleaseIntentEvidence({
        relation: 'intended',
        attemptId: '20000000-0000-4000-8000-000000000001',
        sha: SHA,
      }),
    ).toEqual({ status: 'not-provided' });
    expect(() =>
      ReleaseIntentDeclarationBodySchema.parse({
        schemaVersion: 2,
        purpose: { status: 'not-provided' },
        workItems: {
          status: 'declared',
          items: [
            {
              projectId: 'sample-project',
              repositoryId: 'example/repository',
              workItemId: 'work-item-7',
            },
          ],
        },
        provenance: {
          kind: 'human-authored',
          declaredAt: '2026-08-27T21:01:00.000Z',
        },
        workItemTransitions: { status: 'unknown', reason: 'not-declared' },
      }),
    ).toThrow();
  });

  test('rejects declaration tampering and unbounded work item sets', () => {
    const sealed = declaration();
    expect(() =>
      ReleaseIntentDeclarationSchema.parse({
        ...sealed,
        purpose: { status: 'declared', text: 'Changed after sealing' },
      }),
    ).toThrow('digest differs');
    const item =
      sealed.workItems.status === 'declared' ? sealed.workItems.items[0] : undefined;
    if (!item) throw new Error('work item fixture unavailable');
    expect(() =>
      ReleaseIntentDeclarationBodySchema.parse({
        schemaVersion: 2,
        purpose: { status: 'not-provided' },
        workItems: { status: 'declared', items: Array(257).fill(item) },
        provenance: {
          kind: 'human-authored',
          declaredAt: '2026-08-27T21:01:00.000Z',
        },
        workItemTransitions: { status: 'unknown', reason: 'not-declared' },
      }),
    ).toThrow();
  });

  test('binds repeated SHAs to exact release identities and keeps delivery separate', () => {
    const sealed = declaration();
    expect(sealed.workItemTransitions).toMatchObject({
      status: 'complete',
      interval: {
        predecessor: { sha: SHA, digest: PREDECESSOR.digest },
        current: { sha: SHA, digest: CURRENT.digest },
      },
    });
    expect(PREDECESSOR.sha).toBe(CURRENT.sha);
    expect(PREDECESSOR.digest).not.toBe(CURRENT.digest);
    const intended = bindReleaseIntentEvidence({
      declaration: sealed,
      relation: 'intended',
      invocationId: INVOCATION_A,
      attemptId: '20000000-0000-4000-8000-000000000001',
      sha: SHA,
      changeSetDigest: DIGEST,
    });
    if (intended.status !== 'bound') throw new Error('bound evidence expected');
    expect(intended.delivery.relation).toBe('intended');
    expect(intended.declaration.workItems).toMatchObject({
      status: 'declared',
      items: [{ snapshot: { lifecycle: 'resolved' } }],
    });
  });

  test('keeps transition identity across locator renames', () => {
    const inbox = transition({
      kind: 'resolved',
      occurredAt: '2026-08-27T21:00:00.000Z',
      locator: 'docs/backlog/inbox/work-item.md',
    });
    const done = transition({
      kind: 'resolved',
      occurredAt: '2026-08-27T21:00:00.000Z',
      locator: 'docs/backlog/done/work-item.md',
    });
    expect(inbox.eventId).toBe(done.eventId);
    expect(inbox.locator).not.toBe(done.locator);
  });

  test('represents missing predecessor and absent evidence without a synthetic zero', () => {
    const incomplete = ReleaseWorkItemTransitionEvidenceSchema.parse({
      status: 'incomplete',
      reason: 'missing-predecessor',
      interval: {
        epochId: 'first-known-release',
        predecessor: null,
        current: CURRENT,
        startedAt: '2026-08-27T20:00:00.000Z',
        endedAt: '2026-08-27T22:00:00.000Z',
      },
      transitions: [],
    });
    expect(incomplete.status).toBe('incomplete');
    expect(
      ReleaseWorkItemTransitionEvidenceSchema.parse({
        status: 'unknown',
        reason: 'source-unavailable',
      }),
    ).toEqual({ status: 'unknown', reason: 'source-unavailable' });
  });

  test('rejects duplicate, out-of-order and out-of-epoch transitions', () => {
    const created = transition({
      kind: 'created',
      occurredAt: '2026-08-27T20:30:00.000Z',
    });
    const resolved = transition({
      kind: 'resolved',
      occurredAt: '2026-08-27T21:30:00.000Z',
    });
    const interval = {
      epochId: 'release-epoch-7',
      predecessor: PREDECESSOR,
      current: CURRENT,
      startedAt: '2026-08-27T20:00:00.000Z',
      endedAt: '2026-08-27T22:00:00.000Z',
    };
    expect(() =>
      ReleaseWorkItemTransitionEvidenceSchema.parse({
        status: 'complete',
        interval,
        transitions: [resolved, created],
      }),
    ).toThrow('ordered');
    expect(() =>
      ReleaseWorkItemTransitionEvidenceSchema.parse({
        status: 'complete',
        interval,
        transitions: [created, created],
      }),
    ).toThrow('unique');
    expect(() =>
      ReleaseWorkItemTransitionEvidenceSchema.parse({
        status: 'complete',
        interval,
        transitions: [
          transition({ kind: 'created', occurredAt: '2026-08-27T19:59:59.000Z' }),
        ],
      }),
    ).toThrow('outside');
  });

  test('ships a replayable neutral epoch declaration', () => {
    const sample = JSON.parse(
      readFileSync(
        path.join(
          devkitPackageRoot,
          'release/templates/consumer/release-intent-epoch.json',
        ),
        'utf8',
      ),
    );
    const parsed = ReleaseIntentDeclarationSchema.parse(sample);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.workItemTransitions.status).toBe('complete');
  });

  test('keeps retained version-one evidence readable without accepting it as new input', () => {
    const body = {
      schemaVersion: 1,
      purpose: { status: 'not-provided' },
      workItems: { status: 'none' },
      provenance: {
        kind: 'human-authored',
        declaredAt: '2026-08-27T21:01:00.000Z',
      },
    };
    expect(
      ReleaseIntentEvidenceSchema.parse({
        status: 'bound',
        declaration: { ...body, digest: canonicalDigest(body) },
        delivery: {
          relation: 'delivered',
          invocationId: INVOCATION_A,
          attemptId: '20000000-0000-4000-8000-000000000001',
          sha: SHA,
          changeSetDigest: null,
        },
      }).status,
    ).toBe('bound');
    expect(() => ReleaseIntentDeclarationBodySchema.parse(body)).toThrow();
  });
});
