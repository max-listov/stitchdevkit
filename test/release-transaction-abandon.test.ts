import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileFence, writeFileExactMode } from 'stitchdevkit';
import type { StageCapture } from '../packages/sdk/release/src/engine/command.ts';
import {
  abandonReleaseTransaction,
  describePublishedAttempt,
} from '../scripts/release-transaction/abandon.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/**
 * A transaction seals `version × candidate × intent` before running the gates,
 * which is exactly when a candidate most often needs correcting — and then
 * refuses the corrected one. The refusal is right; having no way out of it was
 * not, and the state root carried five sets of footprints from people renaming
 * directories by hand as root.
 */
describe('an attempt that never left the machine can be abandoned', () => {
  const sealed = {
    schemaVersion: 1,
    invocationId: '00000000-0000-4000-8000-000000000001',
    version: '9.9.9',
    candidateSha: 'a'.repeat(40),
    intentDigest: '0'.repeat(64),
    state: 'gates-running',
    plannedStages: [
      'candidate-sealed',
      'gates-running',
      'gates-passed',
      'tagged',
      'origin-staged',
      'version-published',
      'channel-promoted',
      'origin-verified',
      'release-verified',
    ],
    sealedAt: '2026-08-25T15:00:00Z',
    updatedAt: '2026-08-25T15:00:01Z',
    tagObject: null,
    suiteDigest: null,
    releaseDigest: null,
    receiptDigest: null,
    channelStatementDigest: null,
    channelRevision: null,
    verificationAt: null,
    transitionRevision: 1,
    transitionDigest: '1'.repeat(64),
    previousTransitionDigest: null,
  };

  async function stateRootWith(state: Record<string, unknown>): Promise<string> {
    const root = await tempRoot('devkit-abandon-');
    await mkdir(path.join(root, '9.9.9'), { recursive: true });
    await writeFileExactMode(
      path.join(root, '9.9.9', 'state.json'),
      `${JSON.stringify(state)}\n`,
      { mode: 0o600 },
    );
    return root;
  }

  test('an attempt stopped at its gates is moved aside, not deleted', async () => {
    const root = await stateRootWith(sealed);

    const outcome = await abandonReleaseTransaction({
      stateRoot: root,
      version: '9.9.9',
      suffix: 'probe',
      expectedUid: process.getuid?.() ?? 0,
    });

    expect(outcome).toMatchObject({
      status: 'abandoned',
      version: '9.9.9',
      boundary: 'gates-running',
    });
    /* Moved aside: the record survives and the version is free to be sealed again. */
    expect(await Bun.file(path.join(outcome.archivedAt, 'state.json')).exists()).toBe(
      true,
    );
    expect(await Bun.file(path.join(root, '9.9.9', 'state.json')).exists()).toBe(false);
  });

  /**
   * Past the gates the artifacts are outside this directory and some are
   * signed, so what happens to them is a decision rather than a cleanup.
   */
  test('an attempt that produced a tag is refused by name', async () => {
    const root = await stateRootWith({
      ...sealed,
      state: 'tagged',
      tagObject: 'b'.repeat(40),
    });

    await expect(
      abandonReleaseTransaction({
        stateRoot: root,
        version: '9.9.9',
        suffix: 'probe',
        expectedUid: process.getuid?.() ?? 0,
      }),
    ).rejects.toThrow('release-attempt-published');
  });

  test('an attempt that promoted a channel is refused by name', async () => {
    const root = await stateRootWith({
      ...sealed,
      state: 'channel-promoted',
      channelRevision: 41,
    });

    await expect(
      abandonReleaseTransaction({
        stateRoot: root,
        version: '9.9.9',
        suffix: 'probe',
        expectedUid: process.getuid?.() ?? 0,
      }),
    ).rejects.toThrow('release-attempt-published');
  });

  test('the published half is named rather than guessed at', () => {
    expect(
      describePublishedAttempt({
        state: 'gates-passed',
        tagObject: null,
        suiteDigest: null,
        channelRevision: null,
      }),
    ).toBeNull();
    expect(
      describePublishedAttempt({
        state: 'origin-staged',
        tagObject: null,
        suiteDigest: 'c'.repeat(64),
        channelRevision: null,
      }),
    ).toContain('materialized suite');
  });

  test('an active attempt holding transaction.lock is refused before rename', async () => {
    const root = await stateRootWith(sealed);
    await withFileFence({
      lockFile: path.join(root, '9.9.9', 'transaction.lock'),
      action: async () => {
        await expect(
          abandonReleaseTransaction({
            stateRoot: root,
            version: '9.9.9',
            suffix: 'probe',
            expectedUid: process.getuid?.() ?? 0,
          }),
        ).rejects.toThrow('release-attempt-active');
      },
    });
    expect(await Bun.file(path.join(root, '9.9.9', 'state.json')).exists()).toBe(true);
  });

  const scopeShow =
    (stdout: string, exitCode = 0): StageCapture =>
    async () => ({ exitCode, stdout, stderr: '' });
  const recordedScope = {
    unit: 'devkit-run-f20338d00161.scope',
    manager: 'system',
  };

  test('a live or unreadable recorded gate scope refuses abandon without renaming', async () => {
    const root = await stateRootWith(sealed);
    const scopeFile = path.join(root, '9.9.9', 'gate-scope.json');
    await writeFileExactMode(scopeFile, `${JSON.stringify(recordedScope)}\n`, {
      mode: 0o600,
    });

    await expect(
      abandonReleaseTransaction({
        stateRoot: root,
        version: '9.9.9',
        suffix: 'live-scope',
        expectedUid: process.getuid?.() ?? 0,
        captureScope: scopeShow(
          'LoadState=loaded\nControlGroup=/devkit.slice/devkit-run-f20338d00161.scope\nActiveState=active\nSubState=running\n',
        ),
      }),
    ).rejects.toThrow('release-attempt-gate-scope-active');
    expect(await Bun.file(path.join(root, '9.9.9', 'state.json')).exists()).toBe(true);

    await expect(
      abandonReleaseTransaction({
        stateRoot: root,
        version: '9.9.9',
        suffix: 'unreadable-scope',
        expectedUid: process.getuid?.() ?? 0,
        captureScope: scopeShow('', 1),
      }),
    ).rejects.toThrow('release-attempt-gate-scope-active');
    expect(await Bun.file(path.join(root, '9.9.9', 'state.json')).exists()).toBe(true);

    await writeFile(scopeFile, '{corrupt');
    await expect(
      abandonReleaseTransaction({
        stateRoot: root,
        version: '9.9.9',
        suffix: 'corrupt-scope',
        expectedUid: process.getuid?.() ?? 0,
        captureScope: scopeShow(
          'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
        ),
      }),
    ).rejects.toThrow('release-attempt-gate-scope-active');
    expect(await Bun.file(path.join(root, '9.9.9', 'state.json')).exists()).toBe(true);
  });

  test('a recorded gate scope proven gone lets abandon proceed and archive the attempt', async () => {
    const root = await stateRootWith(sealed);
    await writeFileExactMode(
      path.join(root, '9.9.9', 'gate-scope.json'),
      `${JSON.stringify(recordedScope)}\n`,
      { mode: 0o600 },
    );

    const outcome = await abandonReleaseTransaction({
      stateRoot: root,
      version: '9.9.9',
      suffix: 'gone-scope',
      expectedUid: process.getuid?.() ?? 0,
      captureScope: scopeShow(
        'LoadState=not-found\nControlGroup=\nActiveState=inactive\nSubState=dead\n',
      ),
    });
    expect(outcome.status).toBe('abandoned');
    expect(await Bun.file(path.join(root, '9.9.9', 'state.json')).exists()).toBe(false);
    expect(await Bun.file(path.join(outcome.archivedAt, 'state.json')).exists()).toBe(
      true,
    );
  });
});
