import {
  ReleaseContentSourceUnavailableError,
  readDeclaredReleaseContent,
} from '../release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  type ReleaseContent,
} from '../release/content-contract.ts';
import type { ReleaseGit } from './candidate.ts';

function scopeLibraryReleaseContent(
  content: ReleaseContent,
  tagNames: readonly string[],
): ReleaseContent {
  if (content.status !== 'declared' || tagNames.length === 0) return content;
  const tagSet = new Set(tagNames);
  const matching = content.units.filter((entry) =>
    tagSet.has(`${entry.unit.tagPrefix}${entry.version}`),
  );
  return matching.length > 0 ? { ...content, units: matching } : content;
}

export async function resolveLibraryReleaseContent(input: {
  root: string;
  sha: string;
  version: string;
  tagNames: readonly string[];
  repositoryId: string;
  explicit?: ReleaseContent;
}): Promise<ReleaseContent> {
  let content: ReleaseContent;
  if (input.explicit !== undefined) {
    content = input.explicit;
  } else {
    try {
      content = await readDeclaredReleaseContent({
        repositoryRoot: input.root,
        sha: input.sha,
        repositoryId: input.repositoryId,
      });
    } catch (error) {
      /*
       * A minimal fixture checkout with no committed root package.json has no declared release
       * units; any error while reading declared release units (missing changelog, invalid or
       * conflicting passport, invalid schema) still fails closed before stage 1.
       */
      if (
        error instanceof ReleaseContentSourceUnavailableError &&
        error.file === 'package.json'
      ) {
        return { status: 'unavailable', reason: 'release-unit-not-declared' };
      }
      throw error;
    }
  }
  const scoped = scopeLibraryReleaseContent(content, input.tagNames);
  assertReleaseContentIdentity(scoped, {
    sha: input.sha,
    version: input.version,
    ...(input.explicit === undefined ? { repositoryId: input.repositoryId } : {}),
  });
  assertReleaseContentNotes(scoped);
  return scoped;
}

export async function previousReleaseSha(
  git: ReleaseGit,
  sha: string,
  tagPrefix: string,
): Promise<string | null> {
  try {
    const described = (
      await git([
        'describe',
        '--tags',
        '--abbrev=0',
        '--match',
        `${tagPrefix}*`,
        `${sha}^`,
      ])
    ).trim();
    if (described.length === 0) return null;
    const resolved = (await git(['rev-parse', `${described}^{commit}`])).trim();
    return /^[0-9a-f]{40}$/u.test(resolved) ? resolved : null;
  } catch {
    // tolerates: root commit or missing prior tag simply leaves auto work-item window unavailable
    return null;
  }
}
