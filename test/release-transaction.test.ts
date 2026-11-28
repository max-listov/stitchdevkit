import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileFence, writeFileExactMode } from 'stitchdevkit';
import { canonicalDigest } from '../packages/sdk/src/canonical-json.ts';
import {
  publishAndVerifyRollbackReceipt,
  RollbackReceiptContentSchema,
} from '../scripts/release-rollback-contract.ts';
import {
  RELEASE_TRANSACTION_STAGES,
  ReleaseReceiptContentSchema,
  ReleaseTransactionOutcomeSchema,
  ReleaseTransactionStateSchema,
} from '../scripts/release-transaction/contract.ts';
import { ensureGateWorkspaceAncestors } from '../scripts/release-transaction/gate-workspace.ts';
import {
  boundedRegularFileSize,
  boundedTextTail,
  createBoundedTail,
  MAX_RELEASE_LOG_BYTES,
  readRootOwnedFile,
} from '../scripts/release-transaction/io.ts';
import {
  loadOrCreateReleaseState,
  type ReleaseJournalIdentity,
  type ReleaseJournalPersistBoundary,
  transitionReleaseState,
} from '../scripts/release-transaction/journal.ts';
import { verifyCandidateWorkspace } from '../scripts/release-transaction/workspace-integrity.ts';
import { requireProcess, spawnUnderTest } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('canonical owner release transaction', () => {
  test('publishes one immutable planned-stage contract', () => {
    expect(RELEASE_TRANSACTION_STAGES).toEqual([
      'candidate-sealed',
      'gates-running',
      'gates-passed',
      'tagged',
      'origin-staged',
      'version-published',
      'channel-promoted',
      'origin-verified',
      'release-verified',
    ]);
    expect(ReleaseTransactionStateSchema.safeParse({}).success).toBeFalse();
    expect(ReleaseReceiptContentSchema.safeParse({}).success).toBeFalse();
    expect(
      ReleaseTransactionOutcomeSchema.parse({
        status: 'identity-incomplete',
        expectedKeyId: 'a'.repeat(64),
        privateKeyPath: '/etc/stitchdevkit/origin-private.pem',
      }),
    ).toMatchObject({ status: 'identity-incomplete' });
    /*
     * A failure names where its evidence is. The scratch of a failed attempt is
     * kept — the reclaim only touches finished ones — but nothing said so, and a
     * gate that fails inside the transaction while passing when rerun by hand
     * cannot be diagnosed from anything else. The field is optional so a record
     * written before it existed still reads.
     */
    expect(
      ReleaseTransactionOutcomeSchema.parse({
        status: 'failed',
        boundary: 'gates-running',
        message: 'the gate refused',
        evidenceRoot: '/var/lib/stitchdevkit/release-transactions/9.9.9',
      }),
    ).toMatchObject({
      evidenceRoot: '/var/lib/stitchdevkit/release-transactions/9.9.9',
    });
    expect(
      ReleaseTransactionOutcomeSchema.parse({
        status: 'failed',
        boundary: 'gates-running',
        message: 'the gate refused',
      }).status,
    ).toBe('failed');
  });

  test('kernel fence is released when the controller pipe disappears', async () => {
    const root = await tempRoot('stitchdevkit-release-fence-');
    const lockFile = path.join(root, 'release.lock');
    const holder = spawnUnderTest(
      [
        'flock',
        '--nonblock',
        lockFile,
        'sh',
        '-c',
        "printf 'acquired\\n'; cat >/dev/null",
      ],
      { stdin: 'pipe', stdout: 'pipe' },
    );
    const reader = holder.stdout.getReader();
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toContain('acquired');
    expect(await withFileFence({ lockFile, action: async () => 'unexpected' })).toEqual({
      acquired: false,
    });
    holder.stdin.end();
    await holder.exited;
    expect(await withFileFence({ lockFile, action: async () => 'resumed' })).toEqual({
      acquired: true,
      value: 'resumed',
    });
    reader.releaseLock();
  });

  test('two concurrent transaction controllers produce one fenced loser', async () => {
    const root = await tempRoot('stitchdevkit-release-contenders-');
    let releaseWinner: (() => void) | undefined;
    let announceWinner: (() => void) | undefined;
    const announced = new Promise<void>((resolve) => {
      announceWinner = resolve;
    });
    const held = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });
    try {
      const lockFile = path.join(root, 'release.lock');
      const winner = withFileFence({
        lockFile,
        action: async () => {
          announceWinner?.();
          await held;
          return 'winner';
        },
      });
      await announced;
      expect(await withFileFence({ lockFile, action: async () => 'unexpected' })).toEqual(
        { acquired: false },
      );
      releaseWinner?.();
      expect(await winner).toEqual({ acquired: true, value: 'winner' });
    } finally {
      releaseWinner?.();
    }
  });

  test('gate workspace ancestors are readable without exposing state files', async () => {
    const root = await tempRoot('stitchdevkit-release-traversal-');
    const stateRoot = path.join(root, 'transactions');
    const transactionRoot = path.join(stateRoot, '0.17.17');
    await mkdir(transactionRoot, { recursive: true });
    await chmod(root, 0o711);
    await chmod(stateRoot, 0o711);
    await chmod(transactionRoot, 0o711);
    await ensureGateWorkspaceAncestors(
      [root, stateRoot, transactionRoot],
      process.getuid?.() ?? 0,
    );
    expect((await stat(root)).mode & 0o777).toBe(0o755);
    expect((await stat(stateRoot)).mode & 0o777).toBe(0o755);
    expect((await stat(transactionRoot)).mode & 0o777).toBe(0o755);
  });

  test('candidate workspace is a clean standalone exact object store', async () => {
    const root = await tempRoot('stitchdevkit-release-workspace-');
    await requireProcess(['git', 'init', '-b', 'main'], root);
    await requireProcess(['git', 'config', 'user.email', 'release@example.test'], root);
    await requireProcess(['git', 'config', 'user.name', 'Release Test'], root);
    await writeFile(path.join(root, 'source.ts'), 'export const exact = true;\n');
    await requireProcess(['git', 'add', 'source.ts'], root);
    await requireProcess(['git', 'commit', '-m', 'candidate'], root);
    const candidateSha = await requireProcess(['git', 'rev-parse', 'HEAD'], root);
    const command = async (argv: string[], cwd: string) => {
      const [executable, ...args] = argv;
      if (!executable) throw new Error('A command names an executable');
      return await requireProcess([executable, ...args], cwd);
    };
    await expect(
      verifyCandidateWorkspace({ workspace: root, candidateSha, command }),
    ).resolves.toBeUndefined();
    await writeFile(path.join(root, 'source.ts'), 'export const exact = false;\n');
    await expect(
      verifyCandidateWorkspace({ workspace: root, candidateSha, command }),
    ).rejects.toThrow('bytes changed');
    await requireProcess(['git', 'checkout', '--', 'source.ts'], root);
    await mkdir(path.join(root, '.git', 'objects', 'info'), { recursive: true });
    await writeFile(path.join(root, '.git', 'objects', 'info', 'alternates'), '/tmp\n');
    await expect(
      verifyCandidateWorkspace({ workspace: root, candidateSha, command }),
    ).rejects.toThrow('forbidden Git indirection');
  });

  test('owner reads and command drains are bounded and reject symlinks', async () => {
    const root = await tempRoot('stitchdevkit-release-bounded-');
    const file = path.join(root, 'state.json');
    await writeFileExactMode(file, '{}\n', { mode: 0o600 });
    const expectedUid = process.getuid?.() ?? 0;
    expect(await readRootOwnedFile(file, 16, expectedUid)).toBe('{}\n');
    const link = path.join(root, 'state-link.json');
    await symlink(file, link);
    await expect(readRootOwnedFile(link, 16, expectedUid)).rejects.toThrow();
    await writeFileExactMode(file, 'x'.repeat(17), { mode: 0o600 });
    await expect(readRootOwnedFile(file, 16, expectedUid)).rejects.toThrow(
      'Root-owned bounded file contract failed',
    );
    const boundedTail = createBoundedTail();
    boundedTail.write(Buffer.alloc(700_000, 97));
    boundedTail.write(Buffer.alloc(700_000, 98));
    const tail = boundedTail.finish();
    expect(Buffer.byteLength(tail)).toBe(1_048_576);
    expect(tail.endsWith('b'.repeat(32))).toBeTrue();
    expect(await boundedRegularFileSize(file, 17)).toBe(17);
    await expect(boundedRegularFileSize(link, 17)).rejects.toThrow();
    await expect(boundedRegularFileSize(file, 16)).rejects.toThrow(
      'Bounded regular file contract failed',
    );
  });

  test('reconstructs the exact rollback receipt after channel mutation loss', async () => {
    const root = await tempRoot('devkit-rollback-recovery-');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const content = RollbackReceiptContentSchema.parse({
      schemaVersion: 1,
      operation: 'rollback',
      channel: 'stable',
      fromVersion: '0.17.18',
      fromReleaseDigest: 'a'.repeat(64),
      targetVersion: '0.17.17',
      targetReleaseDigest: 'b'.repeat(64),
      reason: 'verified regression',
      requestedAt: '2026-08-23T10:00:00.000Z',
    });
    const input = {
      content,
      receiptDigest: canonicalDigest(content),
      channelRevision: 7,
      channelStatementDigest: 'c'.repeat(64),
      verifiedAt: '2026-08-23T10:01:00.000Z',
      privateKeyPem,
      publicKeyPem,
      rollbackRoot: root,
      expectedUid: process.getuid?.() ?? 0,
    };
    const recovered = await publishAndVerifyRollbackReceipt(input);
    const retried = await publishAndVerifyRollbackReceipt(input);
    expect(retried).toEqual(recovered);
    expect(retried.channelRevision).toBe(7);
  });

  test('persists the gate attestation timestamp across resume', async () => {
    const root = await tempRoot('devkit-gate-attestation-');
    const identity: ReleaseJournalIdentity = {
      root,
      version: '0.17.18',
      candidateSha: 'd'.repeat(40),
      intentDigest: canonicalDigest({ release: '0.17.18', attestation: true }),
      sealedAt: '2026-08-23T10:00:00.000Z',
      expectedUid: process.getuid?.() ?? 0,
    };
    let state = await loadOrCreateReleaseState(identity);
    state = await transitionReleaseState(identity, state, 'gates-running');
    state = await transitionReleaseState(identity, state, 'gates-passed', {
      verificationAt: '2026-08-23T10:05:00.000Z',
    });
    expect((await loadOrCreateReleaseState(identity)).verificationAt).toBe(
      '2026-08-23T10:05:00.000Z',
    );
  });

  test('repairs every transition after a crash at each durable write boundary', async () => {
    const crashBoundaries: ReleaseJournalPersistBoundary[] = [
      'after-state',
      'after-journal-staged',
      'after-journal-published',
    ];
    for (const crashBoundary of crashBoundaries) {
      const root = await tempRoot('stitchdevkit-release-journal-');
      const identity: ReleaseJournalIdentity = {
        root,
        version: '0.17.18',
        candidateSha: 'a'.repeat(40),
        intentDigest: canonicalDigest({ release: '0.17.18' }),
        sealedAt: '2026-08-23T10:00:00.000Z',
        expectedUid: process.getuid?.() ?? 0,
      };
      let state = await loadOrCreateReleaseState(identity);
      for (const next of RELEASE_TRANSACTION_STAGES.slice(1)) {
        let injected = false;
        await expect(
          transitionReleaseState(identity, state, next, {}, (boundary) => {
            if (boundary === crashBoundary && !injected) {
              injected = true;
              throw new Error(`crash:${boundary}`);
            }
          }),
        ).rejects.toThrow(`crash:${crashBoundary}`);
        const recovered = await loadOrCreateReleaseState(identity);
        expect(recovered.state).toBe(next);
        expect(recovered.invocationId).toBe(state.invocationId);
        expect(recovered.transitionRevision).toBe(state.transitionRevision + 1);
        state = recovered;
      }
    }
  });
});

/**
 * A bound that the value can exceed is not a bound.
 *
 * Cutting a UTF-8 buffer at a byte offset can land inside a character, and
 * decoding the remainder turns that fragment into U+FFFD — three bytes where
 * one or two were cut. Measured: a gates log full of `✓`, `→` and `━` was
 * capped at exactly one mebibyte, written back at 1_048_578 bytes, and the
 * reader's bounded-file contract refused it. The release had already created
 * its tag by then, so the cost of two bytes was a publication that could not
 * complete and a tag pointing at a candidate nothing would ever publish.
 */
describe('a bounded log tail stays bounded after it is decoded', () => {
  /* Three-byte characters, so most cut offsets land mid-sequence. */
  const wide = '✓→━'.repeat(4_096);

  for (const maxBytes of [1_024, 1_025, 1_026, 1_027, 4_096, 12_287]) {
    test(`a ${maxBytes}-byte bound holds for every offset it can cut at`, () => {
      const tail = boundedTextTail(wide, maxBytes);

      expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(maxBytes);
      /* Nothing was replaced: the tail is a suffix of the original text. */
      expect(wide.endsWith(tail)).toBe(true);
      expect(tail).not.toContain('\uFFFD');
    });
  }

  test('a value already inside the bound is returned untouched', () => {
    expect(boundedTextTail('✓→━', MAX_RELEASE_LOG_BYTES)).toBe('✓→━');
  });

  /* The exact size that refused a release: one mebibyte of wide characters. */
  test('a mebibyte of wide characters writes at most a mebibyte', () => {
    const log = '━'.repeat(MAX_RELEASE_LOG_BYTES);

    expect(
      Buffer.byteLength(boundedTextTail(log, MAX_RELEASE_LOG_BYTES)),
    ).toBeLessThanOrEqual(MAX_RELEASE_LOG_BYTES);
  });
});
