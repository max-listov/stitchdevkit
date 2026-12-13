import path from 'node:path';
import { z } from 'zod';
import { repositoryIdFromRemote } from '../../../quality/src/passport-repository-verification.ts';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { PassportRepositoryIdentitySchema } from '../../../src/passport-repository-identity.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import {
  gitTopLevel,
  localOriginPath,
  siblingPassportsDeclaringSource,
  singleOriginUrl,
} from './paired-passport.ts';

const PASSPORT_FILE = '.passport.json';
const PASSPORT_LIMIT_BYTES = 1_048_576;
const PassportIdentitySchema = z.object({ identity: PassportRepositoryIdentitySchema });

/**
 * The project a working directory belongs to, or `null`.
 *
 * The nearest passport above it names it: the product key is `identity.project`, and a passport
 * that declares none names its repository, whose name part is the key when it is one. A passport
 * that is unreadable (a link, an empty or oversized file) or names no usable key answers `null`:
 * guessing a project is worse than naming none.
 *
 * With no passport above it, the checkout it is in still belongs to one when its private working
 * half, checked out beside it, declares it as its source (a public repository keeps no passport of
 * its own), or when it is a clone of a local checkout that belongs to one (a scratch copy taken for
 * a verification). The clone is followed one step: a clone of a clone is not traced further.
 */
export async function passportProjectOf(directory: string): Promise<string | null> {
  return projectOf(path.resolve(directory), 1);
}

async function projectOf(
  directory: string,
  clonesToFollow: number,
): Promise<string | null> {
  const nearest = await nearestPassportProject(directory);
  if (nearest !== 'none') return nearest;
  const top = await gitTopLevel(directory);
  if (top === null) return null;
  // tolerates: an origin Git cannot report names no checkout, so no project is guessed from it.
  const url = await singleOriginUrl(top).catch(() => null);
  if (url === null) return null;
  const local = localOriginPath(url);
  if (local !== null) {
    return clonesToFollow > 0 && path.resolve(local) !== path.resolve(top)
      ? projectOf(path.resolve(local), clonesToFollow - 1)
      : null;
  }
  const repositoryId = repositoryIdFromRemote(url);
  if (repositoryId === null) return null;
  const projects = new Set<string | null>();
  for (const { written } of await siblingPassportsDeclaringSource(top, repositoryId)) {
    projects.add(projectFromWritten(written));
  }
  const [only] = projects;
  return projects.size === 1 && only !== undefined ? only : null;
}

/** The project of the nearest passport above `directory`, `null` when it names none, `'none'` with no passport. */
async function nearestPassportProject(
  directory: string,
): Promise<string | null | 'none'> {
  let current = directory;
  for (;;) {
    const raw = await readBoundedRegularBytes(
      path.join(current, PASSPORT_FILE),
      PASSPORT_LIMIT_BYTES,
    ).catch((error: unknown) => (isMissing(error) ? null : undefined));
    if (raw === undefined) return null;
    if (raw !== null) return projectFromPassport(raw);
    const parent = path.dirname(current);
    if (parent === current) return 'none';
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
  return projectFromWritten(written);
}

function projectFromWritten(written: unknown): string | null {
  const parsed = PassportIdentitySchema.safeParse(written);
  if (!parsed.success) return null;
  const { project, repositoryId } = parsed.data.identity;
  const key = project ?? repositoryId.split('/').at(-1) ?? '';
  return ProjectIdSchema.safeParse(key).success ? key : null;
}
