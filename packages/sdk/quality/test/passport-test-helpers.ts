import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';

export const minimal = {
  schemaVersion: 1,
  identity: { repositoryId: 'owner/repo' },
};

export const pinnedDocumentationRoots = {
  values: ['docs'],
  reason: 'the content fixture intentionally pins the default documentation root',
};

export const pinnedBacklogRoots = {
  values: ['docs/backlog'],
  reason: 'the content fixture intentionally pins the default backlog root',
};

export async function writePassportRepository(
  tempRoot: TemporaryRoot,
  files: Record<string, string>,
): Promise<string> {
  const root = await tempRoot('passport-');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

export async function initialiseGit(
  root: string,
  origins: readonly string[],
): Promise<void> {
  await requireProcess(['git', 'init', '--quiet', root], process.cwd());
  for (const origin of origins)
    await requireProcess(
      ['git', '-C', root, 'config', '--add', 'remote.origin.url', origin],
      process.cwd(),
    );
}
