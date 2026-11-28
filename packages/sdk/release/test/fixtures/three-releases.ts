import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../../src/engine/command.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { runRelease } from '../../src/engine/release.ts';
import { cleanupReleases } from '../../src/engine/stages/cleanup.ts';
import { createReleaseFixture } from '../project-fixture.ts';

/** Three releases of a project that keeps one, so the two older ones are both due for removal. */
export async function threeReleases() {
  const fixture = await createReleaseFixture();
  const first = ReleaseOptionsSchema.parse(fixture.options);
  await runRelease(first);
  const next = async (name: string) => {
    await Bun.write(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
    for (const args of [
      ['add', `${name}.txt`],
      ['commit', '-m', name],
      ['push', 'origin', 'main'],
    ]) {
      await runStageCommand({
        command: 'git',
        args,
        cwd: fixture.publisherRoot,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      });
    }
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    await runRelease(ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha }));
    return sha;
  };
  const second = await next('second');
  const serving = await next('third');
  const layout = createReleaseLayout(first);
  const root = (sha: string) => createReleaseLayout({ ...first, sha }).releaseRoot;
  const releases = async () => (await readdir(layout.releasesRoot)).sort();
  const trash = async () => (await readdir(layout.gcTrashRoot).catch(() => [])).sort();
  const cleanup = () =>
    cleanupReleases(ReleaseOptionsSchema.parse({ ...first, sha: serving }));
  return { first, second, serving, layout, root, releases, trash, cleanup };
}
