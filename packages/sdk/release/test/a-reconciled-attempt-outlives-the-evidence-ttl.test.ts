import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { attemptsNamedByReconciliations } from '../src/engine/stages/cleanup/inventory-artifacts.ts';

const tempRoot = temporaryRoots();

test('a run with no receipts names no attempt', async () => {
  const root = await tempRoot('reconciled-attempts-');
  expect(await attemptsNamedByReconciliations(path.join(root, 'attempts'))).toEqual(
    new Set(),
  );
});

test('a receipt names the attempt files it was proved from', async () => {
  const root = await tempRoot('reconciled-attempts-');
  const receipts = path.join(root, 'pm2-temporary-reconciliations');
  await mkdir(receipts);
  const sha = 'a'.repeat(40);
  const attemptId = '00000000-0000-4000-8000-000000000001';
  await writeFile(
    path.join(receipts, 'receipt.json'),
    JSON.stringify({ attempts: [{ sha, attemptId, sha256: 'b'.repeat(64) }] }),
  );
  expect(await attemptsNamedByReconciliations(path.join(root, 'attempts'))).toEqual(
    new Set([`${sha}-${attemptId}.json`]),
  );
});

test('a receipt that cannot be read keeps every attempt, not none', async () => {
  const root = await tempRoot('reconciled-attempts-');
  const receipts = path.join(root, 'pm2-temporary-reconciliations');
  await mkdir(receipts);
  await writeFile(path.join(receipts, 'torn.json'), '{');
  expect(await attemptsNamedByReconciliations(path.join(root, 'attempts'))).toBeNull();
});
