import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ReleaseWorkItemReferenceSchema,
  readPublicationRuns,
} from 'stitchdevkit/release';
import { canonicalDigest } from '../packages/sdk/src/canonical-json.ts';
import { noteReleaseWorkItems } from '../scripts/release.ts';
import { checkoutGit } from '../scripts/release-candidate.ts';
import { loadOrCreateReleaseState } from '../scripts/release-transaction/journal.ts';
import { candidateReleaseIntent } from '../scripts/release-transaction/publication-intent.ts';
import { projectCanonicalReleaseTransition } from '../scripts/release-transaction/publication-projection.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

const MESSAGE = `feat(release): ship the thing (1.2.0)

- Why this version exists, in the words of whoever released it.`;

/*
 * A reader of the suite's publications could only estimate what a version was for from the tasks
 * closed since the last one. The commit a release seals carries the message its operator wrote for
 * it, so that message is the version's declared purpose, the same on every transition.
 */
async function candidate(): Promise<{ root: string; sha: string }> {
  const root = await tempRoot('devkit-suite-intent-');
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/suite', project: 'example-suite' },
    }),
  );
  await git(root, 'add', '--all');
  await writeFile(path.join(root, '..', `${path.basename(root)}.msg`), MESSAGE);
  await git(root, 'commit', '-F', path.join(root, '..', `${path.basename(root)}.msg`));
  return { root, sha: await git(root, 'rev-parse', 'HEAD') };
}

test('the purpose is the released commit message, and no work item is guessed', async () => {
  const { root, sha } = await candidate();
  const declaration = await candidateReleaseIntent({
    repositoryRoot: root,
    candidateSha: sha,
  });
  expect(declaration.purpose).toEqual({ status: 'declared', text: MESSAGE });
  expect(declaration.workItems).toEqual({ status: 'not-provided' });
  expect(declaration.provenance.kind).toBe('human-authored');
});

test('every transition of the run carries the declaration to its reader', async () => {
  const { root, sha } = await candidate();
  const publicationRoot = path.join(root, '..', `${path.basename(root)}-publications`);
  const state = await loadOrCreateReleaseState({
    root: path.join(root, '..', `${path.basename(root)}-transactions`),
    version: '1.2.0',
    candidateSha: sha,
    intentDigest: canonicalDigest({ release: '1.2.0' }),
    sealedAt: '2026-10-06T14:00:00.000Z',
    expectedUid: process.getuid?.() ?? 0,
  });
  await projectCanonicalReleaseTransition({
    publicationRoot,
    state,
    terminalOutcome: 'failed',
    occurredAt: '2026-10-06T14:05:00.000Z',
    repositoryRoot: root,
    detail: 'bun exited 1: 1 failed test(s): a gate test',
  });
  const page = await readPublicationRuns({ root: publicationRoot });
  if (page.status !== 'ok') throw new Error(`unexpected page ${page.status}`);
  expect(page.runs[0]?.releaseIntent?.purpose).toEqual({
    status: 'declared',
    text: MESSAGE,
  });
  expect(page.runs[0]?.identity.projectId).toBe('example-suite');
});

const ITEMS = [
  ReleaseWorkItemReferenceSchema.parse({
    projectId: 'example-suite',
    repositoryId: 'owner/suite-backlog',
    workItemId: '11111111-1111-4111-8111-111111111111',
    snapshot: {
      revision: 'a'.repeat(40),
      sha256: 'b'.repeat(64),
      lifecycle: 'resolved',
      capturedAt: '2026-10-07T03:00:00.000Z',
    },
    locator: 'docs/backlog/done/2026-10-07-a-task.md',
  }),
];

test('work items the operator noted on the candidate are declared, the same on every read', async () => {
  const { root, sha } = await candidate();
  const file = path.join(root, '..', `${path.basename(root)}.items.json`);
  await writeFile(file, JSON.stringify(ITEMS));
  expect(await noteReleaseWorkItems(checkoutGit(root), sha, file)).toBeNull();
  const first = await candidateReleaseIntent({ repositoryRoot: root, candidateSha: sha });
  const again = await candidateReleaseIntent({ repositoryRoot: root, candidateSha: sha });
  expect(first.workItems).toEqual({ status: 'declared', items: ITEMS });
  expect(again).toEqual(first);
  /* The note is local to the checkout: nothing about it enters the commit. */
  expect(await git(root, 'status', '--porcelain')).toBe('');
});

test('an empty note declares that the release carries no work item', async () => {
  const { root, sha } = await candidate();
  const file = path.join(root, '..', `${path.basename(root)}.items.json`);
  await writeFile(file, '[]');
  expect(await noteReleaseWorkItems(checkoutGit(root), sha, file)).toBeNull();
  expect(
    (await candidateReleaseIntent({ repositoryRoot: root, candidateSha: sha })).workItems,
  ).toEqual({ status: 'none' });
});

test('a work item list that is not one is refused by name before anything is noted', async () => {
  const { root, sha } = await candidate();
  const file = path.join(root, '..', `${path.basename(root)}.items.json`);
  await writeFile(file, JSON.stringify([{ workItemId: 'x' }]));
  expect(await noteReleaseWorkItems(checkoutGit(root), sha, file)).toStartWith(
    `release-work-items-invalid: ${file}:`,
  );
  expect(
    (await candidateReleaseIntent({ repositoryRoot: root, candidateSha: sha })).workItems,
  ).toEqual({ status: 'not-provided' });
});
