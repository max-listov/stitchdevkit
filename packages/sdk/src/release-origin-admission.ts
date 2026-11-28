import path from 'node:path';
import { withExclusiveLock } from 'stitchkit/files';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { originChannelLockPath } from './release-origin-storage.ts';

/** Replica, promotion and channel publication serialize their read/decide/write. */
export async function withOriginChannelAdmission<T>(
  input: { originRoot: string; channel: string; signal?: AbortSignal },
  action: () => Promise<T>,
): Promise<T> {
  const file = `${originChannelLockPath(input.originRoot, input.channel)}.admission`;
  await mkdirExactMode(path.dirname(file), { mode: 0o755, recursive: true });
  return withExclusiveLock(file, action, {
    label: 'origin channel writer',
    mode: 0o600,
    timeoutMs: 30_000,
    ownerlessGraceMs: null,
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
