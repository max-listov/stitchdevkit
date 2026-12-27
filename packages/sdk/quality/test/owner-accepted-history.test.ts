import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import type { OwnerAcceptedHistory } from '../src/owner-accepted-history-contract.ts';
import { PassportSchema } from '../src/passport-schema.ts';

const tempRoot = temporaryRoots();
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const taskName = '2020-01-01-old-task.md';
const taskFile = `docs/backlog/planned/${taskName}`;
const source = `---
title: Historical work
description: It is broken
status: planned
created: 2020-01-01 08:00 +07:00
updated: 2020-01-01 08:00 +07:00
participants:
  - role: implemented
    harness: Codex Desktop
    model: ''
    at: 2020-01-01 08:00 +07:00
---
`;
const evidence = 'The repository owner accepts that the historical author is unknown.\n';
const identity = {
  repositoryId: 'fixture/history',
  project: 'history',
  productName: 'History',
};

async function fixture() {
  const root = await tempRoot('owner-accepted-history-');
  await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
  await writeFile(path.join(root, taskFile), source);
  await writeFile(path.join(root, 'decision.md'), evidence);
  const decision: OwnerAcceptedHistory = {
    task: taskName,
    sha256: hash(source),
    rule: 'missing-required-participant-role',
    token: 'authored',
    acceptedBy: 'repository owner',
    acceptedAt: '2021-01-01T10:00:00+07:00',
    reason: 'Historical author cannot be recovered; owner ended the search.',
    evidence: { file: 'decision.md', sha256: hash(evidence) },
  };
  const declare = async (decisions: readonly OwnerAcceptedHistory[]) =>
    writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity,
        rules: {
          requiredParticipantRoles: [{ roles: ['authored'], since: '2019-01-01' }],
          ownerAcceptedHistory: decisions,
        },
      }),
    );
  await declare([decision]);
  return { root, decision, declare };
}

test('exact public contract preserves the original finding, unknown provenance and raw bytes', async () => {
  const { root } = await fixture();
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(report.rawFindings.map((f) => [f.reason, f.token])).toEqual([
    ['missing-required-participant-role', 'authored'],
  ]);
  expect(report.ownerAcceptedHistory).toHaveLength(1);
  expect(report.authorlessJournals).toBe(1);
  expect(report.outsideFindings).toBe(1);
  expect(describeBacklogContract(report)).toContain('authorship remains unknown');
  expect(describeBacklogContract(report)).not.toContain('all older than the threshold');
  expect((await repairBacklogContract({ root, report })).written).toEqual([]);
  expect(await readFile(path.join(root, taskFile), 'utf8')).toBe(source);
});

test('CLI JSON/text and exit agree with API; no declaration still refuses authored', async () => {
  const { root, declare } = await fixture();
  const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
  const reportPath = path.join(root, 'report.json');
  const accepted = await runProcess(
    ['bun', cli, 'backlog', root, '--report', reportPath],
    root,
  );
  expect(accepted.exitCode).toBe(0);
  expect(accepted.stdout).toContain('owner-accepted historical unknown');
  const json = JSON.parse(await readFile(reportPath, 'utf8'));
  expect(json.ownerAcceptedHistory[0].finding.token).toBe('authored');
  expect(json.rawFindings).toHaveLength(1);
  await declare([]);
  const refused = await runProcess(['bun', cli, 'backlog', root], root);
  expect(refused.exitCode).toBe(1);
  expect(refused.stdout).toContain('missing-required-participant-role');
});

test('different file and other rule remain actionable beside accepted history', async () => {
  const { root } = await fixture();
  await writeFile(
    path.join(root, 'docs/backlog/planned/2020-01-02-other.md'),
    source.replace('status: planned', 'status: inbox'),
  );
  const report = await inspectBacklogContract({ root });
  expect(report.findings.map((f) => f.reason).sort()).toEqual([
    'missing-required-participant-role',
    'status-contradicts-directory',
  ]);
  expect(report.ownerAcceptedHistory).toHaveLength(1);
});

for (const changed of ['task', 'evidence'])
  test(`a byte changed in ${changed} invalidates acceptance`, async () => {
    const { root } = await fixture();
    await writeFile(
      path.join(root, changed === 'task' ? taskFile : 'decision.md'),
      changed === 'task' ? `${source}\n` : `${evidence}\n`,
    );
    await expect(inspectBacklogContract({ root })).rejects.toThrow('digest mismatch');
  });

test('duplicate and unused decisions refuse', async () => {
  const { root, declare, decision } = await fixture();
  await declare([decision, decision]);
  await expect(inspectBacklogContract({ root })).rejects.toThrow('duplicate decision');
  await declare([{ ...decision, task: '2020-01-01-absent.md' }]);
  await expect(inspectBacklogContract({ root })).rejects.toThrow('exactly one canonical');
});

test('new, future and invalid dates cannot turn unknown authorship into accepted history', async () => {
  const { root, declare, decision } = await fixture();
  for (const created of [
    '2022-01-01 08:00 +07:00',
    '2020-02-31 08:00 +07:00',
    '2021-01-01',
  ]) {
    const text = source.replace(
      'created: 2020-01-01 08:00 +07:00',
      `created: ${created}`,
    );
    await writeFile(path.join(root, taskFile), text);
    await declare([{ ...decision, sha256: hash(text) }]);
    await expect(inspectBacklogContract({ root })).rejects.toThrow('provably predate');
  }
  await writeFile(path.join(root, taskFile), source);
  await declare([{ ...decision, acceptedAt: '2999-01-01T00:00:00Z' }]);
  await expect(inspectBacklogContract({ root })).rejects.toThrow('future');
});

test('ambiguous canonical names and symlinked evidence parent refuse', async () => {
  const { root, decision, declare } = await fixture();
  await mkdir(path.join(root, 'docs/backlog/inbox'));
  await writeFile(path.join(root, 'docs/backlog/inbox', taskName), source);
  await expect(inspectBacklogContract({ root })).rejects.toThrow('exactly one canonical');
  await rename(
    path.join(root, 'docs/backlog/inbox', taskName),
    path.join(root, 'duplicate.md'),
  );
  await symlink(root, path.join(root, 'alias'));
  await declare([
    { ...decision, evidence: { ...decision.evidence, file: 'alias/decision.md' } },
  ]);
  await expect(inspectBacklogContract({ root })).rejects.toThrow('not-regular');
});

test('passport refuses wide, malformed and different-rule exceptions', async () => {
  const { decision } = await fixture();
  for (const entry of [
    { ...decision, task: '*.md' },
    { ...decision, task: '../old.md' },
    { ...decision, rule: 'participant-identity' },
    { ...decision, token: 'authored|implemented' },
    { ...decision, acceptedAt: '2021-02-31T00:00:00Z' },
  ])
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity,
        rules: { ownerAcceptedHistory: [entry] },
      }).success,
    ).toBe(false);
});
