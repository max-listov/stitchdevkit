import { expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { RELEASE_TRANSACTION_STAGES } from '../scripts/release-transaction/contract.ts';
import { readRootOwnedFileIfPresent } from '../scripts/release-transaction/io.ts';
import {
  readRecordedState,
  unreadableStateNote,
} from '../scripts/release-transaction/recorded-state.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();
/* The owner check compares the file's uid, so the test asks for its own. */
const uid = process.getuid?.() ?? 0;

/**
 * The transaction reads its receipt to decide whether it already finished, and its state to
 * name the stage a failure stopped at. A file that is there but cannot be trusted or read
 * must stop the caller; only a file that is not there is "nothing recorded".
 */
test('a prior receipt is null when absent and refuses when it exists but cannot be read', async () => {
  const root = await temp('devkit-prior-receipt-');
  const receipt = path.join(root, 'receipt.json');
  expect(await readRootOwnedFileIfPresent(receipt, 1_024, uid)).toBeNull();

  await writeFileExactMode(receipt, '{"ok":true}\n', { mode: 0o600 });
  expect(await readRootOwnedFileIfPresent(receipt, 1_024, uid)).toBe('{"ok":true}\n');

  const link = path.join(root, 'link.json');
  await symlink(receipt, link);
  await expect(readRootOwnedFileIfPresent(link, 1_024, uid)).rejects.toThrow();
  const directory = path.join(root, 'directory.json');
  await mkdir(directory);
  await expect(readRootOwnedFileIfPresent(directory, 1_024, uid)).rejects.toThrow();
  /* A zero-byte receipt is damage, not absence. */
  const empty = path.join(root, 'empty.json');
  await writeFileExactMode(empty, '', { mode: 0o600 });
  await expect(readRootOwnedFileIfPresent(empty, 1_024, uid)).rejects.toThrow(
    'Root-owned bounded file contract failed',
  );
});

function validState() {
  const digest = 'a'.repeat(64);
  return {
    schemaVersion: 1,
    invocationId: '11111111-1111-4111-8111-111111111111',
    version: '1.2.3',
    candidateSha: 'b'.repeat(40),
    intentDigest: digest,
    state: 'gates-running',
    plannedStages: RELEASE_TRANSACTION_STAGES,
    sealedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    tagObject: null,
    suiteDigest: null,
    releaseDigest: null,
    receiptDigest: null,
    channelStatementDigest: null,
    channelRevision: null,
    verificationAt: null,
    transitionRevision: 1,
    transitionDigest: digest,
    previousTransitionDigest: null,
  };
}

test('the recorded state is absent, unavailable or the state — never a default boundary', async () => {
  const root = await temp('devkit-recorded-state-');
  const file = path.join(root, 'state.json');
  expect(await readRecordedState(file, uid)).toEqual({ status: 'absent' });

  await writeFileExactMode(file, `${JSON.stringify(validState())}\n`, { mode: 0o600 });
  const ok = await readRecordedState(file, uid);
  expect(ok.status).toBe('ok');
  if (ok.status === 'ok') expect(ok.value.state).toBe('gates-running');

  const damages: [string, string][] = [
    ['invalid JSON', '{ not json'],
    ['a document of another shape', '{"schemaVersion":2}'],
  ];
  for (const [name, bytes] of damages) {
    await writeFileExactMode(file, bytes, { mode: 0o600 });
    const read = await readRecordedState(file, uid);
    expect(read.status, name).toBe('unavailable');
    if (read.status === 'unavailable') expect(read.cause).toBeInstanceOf(Error);
  }

  const asDirectory = path.join(root, 'as-directory');
  await mkdir(asDirectory);
  expect((await readRecordedState(asDirectory, uid)).status).toBe('unavailable');
});

test('the note a failure record adds names the unreadable state and says the boundary was not measured', () => {
  const note = unreadableStateNote(new Error('EIO: i/o error, read'));
  expect(note).toContain('EIO: i/o error, read');
  expect(note).toContain('was not measured');
});
