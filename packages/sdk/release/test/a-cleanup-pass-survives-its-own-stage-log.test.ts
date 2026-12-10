import { expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  type ReleaseOptions,
  ReleaseOptionsSchema,
} from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * The running release writes its stage log into the attempts directory, which the retention
 * inventory reads as evidence. The cleanup's own commands append to that log, so between the
 * plan and the revalidation before the second removal the log was larger and newer than
 * planned, and the pass ended `Release cleanup partial: <sha>: artifact identity changed after
 * retention inventory` — after a release that had otherwise succeeded. Any pass that removes
 * two things met it: a tightened retention here, a rollback over a failed release on a node.
 */

async function commit(root: string, file: string): Promise<string> {
  await writeFile(path.join(root, file), `${file}\n`);
  await git(root, 'add', file);
  await git(root, 'commit', '-m', file);
  await git(root, 'push', 'origin', 'main');
  return git(root, 'rev-parse', 'HEAD');
}

async function promoted(options: ReleaseOptions): Promise<ReleaseOptions> {
  const rehearsal = ReleaseOptionsSchema.parse({ ...options, command: 'rehearse' });
  await runRelease(rehearsal);
  const receipt = JSON.parse(
    await readFile(createReleaseLayout(rehearsal).rehearsalReceiptPath, 'utf8'),
  );
  return ReleaseOptionsSchema.parse({
    ...options,
    command: 'deploy',
    candidateDigest: receipt.candidateDigest,
  });
}

test('a cleanup pass that removes two generations completes beside the log the run is writing', async () => {
  const fixture = await createReleaseFixture({ retainedReleases: 3 });
  await runRelease(fixture.options);
  for (const name of ['second.txt', 'third.txt']) {
    const sha = await commit(fixture.publisherRoot, name);
    await runRelease(
      await promoted(ReleaseOptionsSchema.parse({ ...fixture.options, sha })),
    );
  }
  const sha = await commit(fixture.publisherRoot, 'fourth.txt');
  const tighter = ReleaseOptionsSchema.parse({
    ...fixture.options,
    sha,
    project: boundReleaseProject({ ...fixture.project, retainedReleases: 1 }),
  });
  const layout = createReleaseLayout(tighter);
  const before = await readdir(layout.releasesRoot);
  expect(before).toHaveLength(3);
  await runRelease(await promoted(tighter));

  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
  );
  expect(attempt.status).toBe('verified');
  /* The pass got past its first removal: two of the three earlier generations are gone. */
  const after = await readdir(layout.releasesRoot);
  expect(before.filter((root) => !after.includes(root)).length).toBeGreaterThanOrEqual(2);
  /* The log that moved is still there and still the run's: kept out of the plan, not removed. */
  expect(await readdir(layout.attemptsRoot)).toContain(
    `${sha}-${attempt.attemptId}.log.jsonl`,
  );
}, 180_000);
