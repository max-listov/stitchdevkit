import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { evaluateBacklogRatchet, measureBacklogDebt } from '../src/backlog-ratchet.ts';

const tempRoot = temporaryRoots();

test('valid cross-repo references live in externalRelations without inflating outsideFindings or breaking a ratchet', async () => {
  const root = await tempRoot('backlog-ratchet-external-');
  await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
  await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
  await writeFile(
    path.join(root, 'docs/backlog/done/2026-10-01-local-done.md'),
    '---\ntitle: Local closed task\nstatus: done\ncreated: 2026-10-01\nupdated: 2026-10-01\ncompleted: 2026-10-01\n---\n\nSee docs/backlog/done/2026-10-01-local-done.md.\n',
  );
  await writeFile(
    path.join(root, 'docs/backlog/planned/2026-11-01-handoff.md'),
    '---\ntitle: Received handoff\ndescription: It is broken\nstatus: planned\ncreated: 2026-11-01\nupdated: 2026-11-01\nrelated:\n  - example-org/sender-a:2026-11-01-origin.md\n  - example-org/sender-b:2026-11-01-context.md\ncategory: feature\npriority: normal\n---\n',
  );
  const report = await inspectBacklogContract({
    root,
    repositoryKey: 'example-org/library-dev',
  });
  expect(report.findings).toEqual([]);
  expect(report.externalRelations).toBe(2);
  expect(report.outsideFindings).toBe(1);
  const verdict = evaluateBacklogRatchet(report, {
    outsideFindings: 1,
    unexaminedProseInClosedRecords: 1,
    unexaminedProseStillMoving: 0,
    unexaminedProseDead: 0,
    unsettleableByReason: {},
  });
  expect(verdict.ok).toBe(true);
  expect(verdict.measured.externalRelations).toBe(2);
  expect(verdict.measured.outsideFindings).toBe(1);
});

test('paired sourceRepository resolves product-keyed task links locally and refuses missing ones', async () => {
  const root = await tempRoot('backlog-ratchet-paired-');
  await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'example-org/library-dev',
          project: 'library',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'example-org/library',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(root, 'docs/backlog/planned/2026-11-01-target.md'),
    '---\ntitle: Canonical target\ndescription: It is broken\nstatus: planned\ncreated: 2026-11-01\nupdated: 2026-11-01\ncategory: feature\npriority: normal\n---\n',
  );
  await writeFile(
    path.join(root, 'docs/backlog/planned/2026-11-02-caller.md'),
    '---\ntitle: Links by product key\ndescription: It is broken\nstatus: planned\ncreated: 2026-11-02\nupdated: 2026-11-02\nrelated:\n  - example-org/library:2026-11-01-target.md\n  - example-org/library:docs/architecture/design.md\n  - example-org/other-app:2026-11-02-upstream.md\ncategory: feature\npriority: normal\n---\n',
  );
  const healthy = await inspectBacklogContract({ root });
  expect(healthy.findings).toEqual([]);
  expect(healthy.taskRelations.edges).toEqual([
    expect.objectContaining({
      source: 'example-org/library-dev:docs/backlog/planned/2026-11-02-caller.md',
      target: 'example-org/library-dev:docs/backlog/planned/2026-11-01-target.md',
    }),
  ]);
  expect(healthy.externalRelations).toBe(2);
  expect(healthy.outsideFindings).toBe(0);

  await writeFile(
    path.join(root, 'docs/backlog/planned/2026-11-02-caller.md'),
    '---\ntitle: Broken product key link\ndescription: It is broken\nstatus: planned\ncreated: 2026-11-02\nupdated: 2026-11-02\nrelated:\n  - example-org/library:2026-11-01-missing.md\ncategory: feature\npriority: normal\n---\n',
  );
  const broken = await inspectBacklogContract({ root });
  expect(broken.findings.map((finding) => finding.reason)).toContain(
    'unknown-relation-target',
  );
});

test('evaluateBacklogRatchet catches actionable findings, scalar overflows and unexpected unsettleable reasons', () => {
  const sample = {
    findings: [
      {
        file: 'docs/backlog/planned/2026-11-01-a.md',
        line: 1,
        token: 'status',
        reason: 'status-mismatch',
        hint: 'fix',
        repairable: false,
      },
    ],
    outsideFindings: 4,
    externalRelations: 99,
    warnings: [],
    unsettleable: [
      {
        file: 'docs/backlog/done/2026-09-01-a.md',
        line: 1,
        token: 'x',
        reason: 'undeclared-field',
        hint: 'archived',
        repairable: false,
      },
      {
        file: 'docs/backlog/done/2026-09-02-b.md',
        line: 1,
        token: 'y',
        reason: 'field-order',
        hint: 'archived',
        repairable: false,
      },
    ],
    unexaminedProseInClosedRecords: 2,
    unexaminedProseStillMoving: 1,
    unexaminedProseAlreadyRotted: 0,
    unexaminedProseDead: 0,
    unexaminedProsePatterns: 0,
    proseExecutors: 1,
    authorlessJournals: 0,
  };
  expect(measureBacklogDebt(sample).unsettleableByReason).toEqual({
    'field-order': 1,
    'undeclared-field': 1,
  });
  const failed = evaluateBacklogRatchet(sample, {
    outsideFindings: 3,
    unexaminedProseStillMoving: 0,
    unsettleableByReason: { 'undeclared-field': 1 },
  });
  expect(failed.ok).toBe(false);
  if (!failed.ok) {
    expect(failed.breaches).toEqual([
      { metric: 'findings', actual: 1, limit: 0 },
      { metric: 'outsideFindings', actual: 4, limit: 3 },
      { metric: 'unexaminedProseStillMoving', actual: 1, limit: 0 },
      {
        metric: 'unsettleableByReason',
        reason: 'field-order',
        actual: 1,
        limit: 0,
      },
    ]);
  }
  const permitted = evaluateBacklogRatchet(
    { ...sample, findings: [] },
    {
      outsideFindings: 4,
      unsettleableTotal: 2,
      unsettleableByReason: { 'undeclared-field': 1 },
      allowUnexpectedUnsettleableReasons: true,
    },
  );
  expect(permitted.ok).toBe(true);
});
