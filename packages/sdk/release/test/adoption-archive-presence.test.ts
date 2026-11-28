import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { resolveDeploymentPlan } from '../src/deployment/plan.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import {
  objectReadBudget,
  parseGitFileEntry,
  readGitFileEntry,
  readGitText,
} from '../src/system/repository-path.ts';
import { createSuiteAdoptionFixture } from './suite-adoption-fixture.ts';

const tempRoot = temporaryRoots();

async function packedArchive(): Promise<Uint8Array> {
  const root = await tempRoot('devkit-adoption-archive-');
  await mkdir(path.join(root, 'package'));
  await Bun.write(path.join(root, 'package/package.json'), '{"name":"archive-control"}');
  await Bun.write(path.join(root, 'package/data.bin'), randomBytes(1_366_630));
  await runStageCommand({
    command: 'tar',
    args: ['-czf', 'packed.tgz', 'package'],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const archive = new Uint8Array(
    await Bun.file(path.join(root, 'packed.tgz')).arrayBuffer(),
  );
  expect(archive.byteLength).toBeGreaterThan(1_048_576);
  return archive;
}

test('large packed archives in both commits are read, and an update from them is a full release', async () => {
  const fixture = await createSuiteAdoptionFixture({
    archiveBytes: await packedArchive(),
  });
  const archive = 'vendor/stitchdevkit/stitchdevkit-release-0.2.7.tgz';
  /*
   * The reader admits the whole object: a file larger than the stage diagnostic budget is read,
   * not refused. The archive is binary, so this only proves the read completed; the plan below
   * still judges the surrounding update on its own terms.
   */
  expect(
    await readGitText({
      projectRoot: fixture.publisherRoot,
      sha: fixture.targetSha,
      pathname: archive,
    }),
  ).not.toBeNull();
  /*
   * Three-package receipts predate the runtime graph statement, so the package files are ordinary
   * inputs of the update: a selective release of one component is refused, and a full one is made.
   */
  await expect(
    resolveDeploymentPlan({
      config: fixture.config,
      activeSha: fixture.activeSha,
      targetSha: fixture.targetSha,
      requestedComponents: ['backend'],
    }),
  ).rejects.toThrow('unclassified-runtime-input');
  for (const name of ['dist', 'quality', 'release']) {
    expect(
      await readGitFileEntry({
        projectRoot: fixture.publisherRoot,
        sha: fixture.activeSha,
        pathname: `vendor/stitchdevkit/stitchdevkit-${name}-0.2.6.tgz`,
      }),
    ).not.toBeNull();
  }
  const full = await resolveDeploymentPlan({
    config: fixture.config,
    activeSha: fixture.activeSha,
    targetSha: fixture.targetSha,
    forceFull: true,
  });
  expect(full?.kind).toBe('full');
  expect(full?.components).toEqual(['backend', 'frontend']);
  expect(full?.adoptionPaths).toEqual([]);
  // Working-tree disappearance cannot erase a file in the declared commit.
  await rm(path.join(fixture.publisherRoot, archive));
  expect(
    await readGitFileEntry({
      projectRoot: fixture.publisherRoot,
      sha: fixture.targetSha,
      pathname: archive,
    }),
  ).not.toBeNull();
}, 30_000);

test('small and empty committed files pass; missing, non-file and invalid source refuse honestly', async () => {
  const fixture = await createSuiteAdoptionFixture();
  await Bun.write(path.join(fixture.publisherRoot, 'empty.tgz'), new Uint8Array());
  await Bun.write(path.join(fixture.publisherRoot, 'literal[1].tgz'), 'small');
  await symlink('empty.tgz', path.join(fixture.publisherRoot, 'link.tgz'));
  await runStageCommand({
    command: 'git',
    args: ['add', 'empty.tgz', 'literal[1].tgz', 'link.tgz'],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', 'test: commit archive type controls'],
    cwd: fixture.publisherRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const sha = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  const input = { projectRoot: fixture.publisherRoot, sha, pathname: 'empty.tgz' };
  expect(await readGitFileEntry(input)).toMatchObject({ objectBytes: 0 });
  expect(await readGitFileEntry({ ...input, pathname: 'literal[1].tgz' })).not.toBeNull();
  expect(await readGitFileEntry({ ...input, pathname: 'literal*.tgz' })).toBeNull();
  expect(await readGitFileEntry({ ...input, pathname: 'absent.tgz' })).toBeNull();
  /* Reading follows the same listing: a path that is not in the commit is null, a file is its text. */
  expect(await readGitText({ ...input, pathname: 'absent.tgz' })).toBeNull();
  expect(await readGitText({ ...input, pathname: 'literal[1].tgz' })).toBe('small');
  /* An empty object reads as an empty string: the read budget's floor is what keeps it legal. */
  expect(await readGitText({ ...input, pathname: 'empty.tgz' })).toBe('');
  /* A commit git cannot resolve is a failed read, never an absent file. */
  await expect(
    readGitText({ ...input, sha: '0'.repeat(40), pathname: 'empty.tgz' }),
  ).rejects.toThrow('repository-object-probe-failed');
  await expect(
    readGitFileEntry({ ...input, pathname: 'vendor/stitchdevkit' }),
  ).rejects.toThrow('repository-path-not-regular-file: vendor/stitchdevkit');
  await expect(readGitFileEntry({ ...input, pathname: 'link.tgz' })).rejects.toThrow(
    'repository-path-not-regular-file: link.tgz',
  );
  await expect(readGitFileEntry({ ...input, pathname: '../escape.tgz' })).rejects.toThrow(
    'escapes repository',
  );
  await expect(readGitFileEntry({ ...input, sha: 'HEAD' })).rejects.toThrow(
    'repository-source-sha-invalid: empty.tgz',
  );
  await expect(readGitFileEntry({ ...input, sha: 'f'.repeat(40) })).rejects.toThrow(
    'repository-object-probe-failed: empty.tgz',
  );
  const tree = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD^{tree}'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  await expect(readGitFileEntry({ ...input, sha: tree })).rejects.toThrow(
    'repository-object-probe-failed: empty.tgz',
  );
  const blob = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', `${sha}:empty.tgz`],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  await rm(
    path.join(fixture.publisherRoot, '.git/objects', blob.slice(0, 2), blob.slice(2)),
  );
  await expect(readGitFileEntry(input)).rejects.toThrow(
    'repository-object-probe-failed: empty.tgz',
  );
}, 30_000);

test('metadata parser rejects truncated, multiple, malformed and substituted entries', () => {
  const input = { sha: 'a'.repeat(40), pathname: 'archive.tgz', stdout: '' };
  const objectId = 'b'.repeat(40);
  const row = `100644 blob ${objectId}      32\tarchive.tgz\0`;
  expect(parseGitFileEntry(input)).toBeNull();
  expect(parseGitFileEntry({ ...input, stdout: row })).toEqual({
    objectId,
    objectBytes: 32,
  });
  for (const stdout of [
    row.slice(0, -1),
    row + row,
    row.replace('blob', 'invalid'),
    row.replace('archive.tgz', 'other.tgz'),
    row.replace('100644', 'notmode'),
  ])
    expect(() => parseGitFileEntry({ ...input, stdout })).toThrow(
      'repository-object-metadata-invalid: archive.tgz',
    );
});

test('an object read is bounded by the content budget whatever the object states', () => {
  expect(objectReadBudget(0)).toBe(STAGE_OUTPUT_MAX_BYTES);
  expect(objectReadBudget(STAGE_OUTPUT_MAX_BYTES + 1)).toBe(STAGE_OUTPUT_MAX_BYTES + 1);
  expect(objectReadBudget(REPOSITORY_CONTENT_MAX_BYTES * 2)).toBe(
    REPOSITORY_CONTENT_MAX_BYTES,
  );
});
