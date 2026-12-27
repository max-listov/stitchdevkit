import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';

export type HostAppsIdentityCutoverStateName =
  'active-manifest' | 'catalog' | 'roots' | 'reservations' | 'receipt';

interface HostAppsIdentityCutoverSnapshot {
  target: string;
  bytes: string | null;
  mode: number;
}

export function readOptionalFile(target: string): Promise<string | null> {
  return orNullWhenAbsent(() => readFile(target, 'utf8'));
}

export async function captureIdentityCutoverFile(
  target: string,
  mode: number,
): Promise<HostAppsIdentityCutoverSnapshot> {
  return { target, bytes: await readOptionalFile(target), mode };
}

export async function writeIdentityCutoverFile(
  target: string,
  bytes: string,
  mode: number,
): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, bytes, { mode });
}

export async function restoreIdentityCutoverFile(
  snapshot: HostAppsIdentityCutoverSnapshot,
): Promise<void> {
  if (snapshot.bytes === null) {
    await unlink(snapshot.target).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    return;
  }
  await writeIdentityCutoverFile(snapshot.target, snapshot.bytes, snapshot.mode);
}
