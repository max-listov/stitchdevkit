import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';

/**
 * `bun.lock` records each workspace package's own version, and that record is
 * derived: `bun install --frozen-lockfile` accepts a lock whose workspace
 * versions lag the manifests (measured on a scratch workspace: exit 0, "no
 * changes"), so a bump that forgets to regenerate it passes the install gate
 * and ships a lock that disagrees with the suite.
 */
export interface LockfileVersionDrift {
  workspace: string;
  manifest: string;
  lock: string | null;
}

/** What a file holds, or `null` when it is absent; any other failure is not "no file" and propagates. */
async function readIfPresent<Value>(read: () => Promise<Value>): Promise<Value | null> {
  return read().catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
}

/**
 * The workspaces whose recorded version differs from their manifest. A suite
 * without a lockfile or a package directory without a manifest records nothing
 * to disagree; an unreadable or malformed file is a failure of the check
 * itself and propagates, because "could not look" must not read as "no drift".
 */
export async function lockfileVersionDrift(
  root: string,
): Promise<LockfileVersionDrift[]> {
  const lock = await readIfPresent(() => Bun.file(path.join(root, 'bun.lock')).text());
  if (lock === null) return [];
  const drift: LockfileVersionDrift[] = [];
  const entries = await readdir(path.join(root, 'packages'), { withFileTypes: true });
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const manifest = await readIfPresent(() =>
      Bun.file(path.join(root, 'packages', entry.name, 'package.json')).json(),
    );
    if (manifest === null || typeof manifest.version !== 'string') continue;
    /* `version` precedes the first nested object (`bin`, dependencies) of the entry. */
    const block = lock.match(
      new RegExp(`"packages/${entry.name}": \\{[^{}]*?"version": "([^"]+)"`),
    );
    const recorded = block?.[1] ?? null;
    if (recorded !== manifest.version) {
      drift.push({
        workspace: `packages/${entry.name}`,
        manifest: manifest.version,
        lock: recorded,
      });
    }
  }
  return drift;
}
