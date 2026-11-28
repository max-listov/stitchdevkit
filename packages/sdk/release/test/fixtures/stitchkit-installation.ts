import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const StitchkitManifestSchema = z.object({
  name: z.literal('stitchkit'),
  version: z.string(),
});

/** The package root and version of the StitchKit a directory resolves, or null when it resolves none. */
export function stitchkitInstallation(
  from: string,
): { root: string; version: string } | null {
  let entry: string;
  try {
    entry = Bun.resolveSync('stitchkit', from);
  } catch {
    // tolerates: a directory without StitchKit has no installation to bind, which the caller handles
    return null;
  }
  for (let directory = path.dirname(entry); ; directory = path.dirname(directory)) {
    const manifestPath = path.join(directory, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = StitchkitManifestSchema.safeParse(
        JSON.parse(readFileSync(manifestPath, 'utf8')),
      );
      if (manifest.success) return { root: directory, version: manifest.data.version };
    }
    if (path.dirname(directory) === directory) return null;
  }
}
