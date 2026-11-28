import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';

/**
 * Refuse a runtime root that reaches its directory through a symbolic link.
 *
 * The engine compares paths it resolves with paths it was given: the serving release's root
 * against `releases/<sha>`, a process's working directory against its release root. On macOS
 * `/tmp`, `/var` and `/etc` are links into `/private`, so a root declared under one of them
 * resolves to a different string, and a release failed in the middle of prepare or activation
 * with `release-inventory-boundary-mismatch` or `Process cwd is outside its binding` — a
 * correct check reporting a mismatch nobody could read as "declare the real path". The root is
 * not rewritten here: it is identity in manifests and the catalog, and quietly substituting
 * another string would change it. It is refused, before the first write, with the path to
 * declare instead.
 *
 * A root that does not exist yet is judged by its nearest existing ancestor.
 */
export async function assertCanonicalRuntimeRoot(runtimeRoot: string): Promise<void> {
  const declared = path.resolve(runtimeRoot);
  const resolved = await resolveThroughExistingAncestor(declared);
  if (resolved !== declared)
    throw new Error(
      `runtime-root-not-canonical: ${declared} reaches its directory through a symbolic link and resolves to ${resolved}; the engine compares resolved paths with declared ones, so declare ${resolved} as the runtime root`,
    );
}

async function resolveThroughExistingAncestor(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}
