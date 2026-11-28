import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { type ExclusiveLockOptions, withExclusiveLock } from 'stitchkit/files';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { readTextOrNull } from '../fs-presence.ts';
import { gateLockFiles } from './gate-lock-paths.ts';
import { metadataOutput } from './support.ts';

/** The environment variable every gate command carries: it names the attestation its verifier writes. */
export const VERIFY_ACTIVE_ENV = 'DEVKIT_VERIFY_ACTIVE';

/**
 * How a gate lock is taken. A full consumer gate is minutes, so the wait covers one. Age grants
 * nothing: a lock whose owner cannot be shown dead is kept (`ownerlessGraceMs: null`), and only
 * an owner provably gone on this machine is replaced. The refusal names the holder.
 */
const GATE_LOCK_OPTIONS = {
  label: 'consumer gate verification',
  timeoutMs: 1_800_000,
  ownerlessGraceMs: null,
  mode: 0o600,
} satisfies ExclusiveLockOptions;

/**
 * Keeps the lock files out of `git status`: a gate that requires a clean tree would otherwise
 * fail on the lock its own verifier holds. They are listed in the repository's `info/exclude`,
 * the local ignore file that is not committed and not the consumer's to maintain. A directory
 * that is not a git work tree has nothing for git to show.
 */
async function keepLockOutOfGit(root: string, attestationPath: string): Promise<void> {
  const exclude = await metadataOutput(
    ['git', 'rev-parse', '--git-path', 'info/exclude', '--show-toplevel'],
    root,
  );
  if (exclude.exitCode !== 0) return;
  const [excludePath, toplevel] = exclude.output.split('\n');
  if (!excludePath || !toplevel) return;
  const file = path.resolve(root, excludePath);
  const existing = new Set(((await readTextOrNull(file)) ?? '').split('\n'));
  const missing = gateLockFiles(attestationPath)
    .map((lock) => `/${path.relative(toplevel, lock).replaceAll('\\', '/')}`)
    .filter((entry) => !existing.has(entry));
  if (missing.length === 0) return;
  await mkdirExactMode(path.dirname(file), { mode: 0o755, recursive: true });
  await appendFile(file, `${missing.join('\n')}\n`);
}

/**
 * Hold the consumer's gate for the duration of `action`: two verifiers started side by side must
 * not run the same gate twice or interleave writes to the shared attestation.
 */
export async function withGateLock<T>(
  input: {
    lockPath: string;
    root: string;
    attestationPath: string;
    /** How long to wait for a held gate, in milliseconds; the declared bound of a full gate when unset. */
    waitMs?: number;
  },
  action: () => Promise<T>,
): Promise<T> {
  /*
   * The attestation path is the consumer's to declare, so its directory may not exist yet — an
   * untracked location in a fresh clone has nothing to create it.
   */
  await mkdirExactMode(path.dirname(input.lockPath), { mode: 0o750, recursive: true });
  await keepLockOutOfGit(input.root, input.attestationPath);
  return withExclusiveLock(input.lockPath, action, {
    ...GATE_LOCK_OPTIONS,
    timeoutMs: input.waitMs ?? GATE_LOCK_OPTIONS.timeoutMs,
  });
}
