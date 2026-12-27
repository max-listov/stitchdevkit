import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ReleaseProject } from '../contract/project.ts';

/** Capture the resolved data declaration. The runner checksum separately binds its code. */
export function installationProjectDigest(project: ReleaseProject): string {
  return canonicalDigest(
    JSON.parse(
      JSON.stringify(project, (_key, value: unknown) =>
        typeof value === 'function' ? null : value,
      ),
    ),
  );
}
