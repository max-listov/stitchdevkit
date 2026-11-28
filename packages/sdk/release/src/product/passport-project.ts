import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ProjectIdSchema } from '../contract/observation.ts';

const PASSPORT_FILE = '.passport.json';
const PASSPORT_LIMIT_BYTES = 1_048_576;
const PassportIdentitySchema = z.object({ identity: PassportRepositoryIdentitySchema });

/**
 * The project a working directory belongs to by the nearest passport above it, or `null`.
 *
 * An observed PM2 process used to be identified by a digest of its name: four processes of one
 * project became four projects named `pm2-<digest>`, and nothing tied them to the project's runs,
 * although the directory each runs in declares the project in its passport. The product key is
 * `identity.project`; a passport that declares none names its repository, whose name part is the
 * key when it is one. A passport that is unreadable (a link, an empty or oversized file) or names
 * no usable key answers `null`: guessing a project is worse than naming none.
 */
export async function passportProjectOf(directory: string): Promise<string | null> {
  let current = path.resolve(directory);
  for (;;) {
    const raw = await readBoundedRegularBytes(
      path.join(current, PASSPORT_FILE),
      PASSPORT_LIMIT_BYTES,
    ).catch((error: unknown) => (isMissing(error) ? null : undefined));
    if (raw === undefined) return null;
    if (raw !== null) return projectFromPassport(raw);
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function projectFromPassport(raw: Uint8Array): string | null {
  let written: unknown;
  try {
    written = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    // tolerates: a passport that is not JSON cannot provide a project key.
    return null;
  }
  const parsed = PassportIdentitySchema.safeParse(written);
  if (!parsed.success) return null;
  const { project, repositoryId } = parsed.data.identity;
  const key = project ?? repositoryId.split('/').at(-1) ?? '';
  return ProjectIdSchema.safeParse(key).success ? key : null;
}
