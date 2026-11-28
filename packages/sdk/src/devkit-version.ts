import { z } from 'zod';
import packageManifest from '../package.json' with { type: 'json' };

const DevkitManifestSchema = z.object({ version: z.string().min(1) });

/**
 * The version of the DevKit this code belongs to, read from its own manifest, or `unknown` when
 * the manifest names none. One answer for what Quality writes into a gate's witness and a report,
 * for whether a gate run may be reused, and for the DevKit that names a release.
 *
 * A green report from a checker that predates a finding is indistinguishable from a green report
 * with nothing to find, and that is not hypothetical: one consumer's vendored copy was two minor
 * versions behind, so twenty-one unreadable files were reported as "374 tasks, green" — by a
 * checker that had never heard of the finding.
 */
export function devkitVersion(): string {
  const parsed = DevkitManifestSchema.safeParse(packageManifest);
  return parsed.success ? parsed.data.version : 'unknown';
}

/** The `repository` field declared in DevKit's own `package.json`, bundled for compiled binaries. */
export function devkitManifestRepository(): unknown {
  return 'repository' in packageManifest ? packageManifest.repository : undefined;
}
