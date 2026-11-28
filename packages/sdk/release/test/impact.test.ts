import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { analyzeReleaseImpact } from '../src/plan/impact.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function commitFile(
  root: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const target = path.join(root, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await Bun.write(target, content);
  await runStageCommand({
    command: 'git',
    args: ['add', relativePath],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['commit', '-m', relativePath],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  return git(root, 'rev-parse', 'HEAD');
}

describe('release impact', () => {
  test('classifies an explicit documentation-only range as no-op', async () => {
    const fixture = await createReleaseFixture();
    const nextSha = await commitFile(
      fixture.publisherRoot,
      'docs/release.md',
      'documentation\n',
    );

    expect(
      await analyzeReleaseImpact({
        projectRoot: fixture.publisherRoot,
        branch: 'main',
        fromSha: fixture.sha,
        toSha: nextSha,
        policy: { ignoredPaths: ['docs/**', 'README.md'] },
      }),
    ).toEqual({ decision: 'no-op', changedPaths: ['docs/release.md'] });
  });

  test('requires release when any changed path is not ignored', async () => {
    const fixture = await createReleaseFixture();
    await writeFile(path.join(fixture.publisherRoot, 'README.md'), 'docs\n');
    await writeFile(path.join(fixture.publisherRoot, 'service.ts'), 'export {};\n');
    await runStageCommand({
      command: 'git',
      args: ['add', '.'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'application change'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const nextSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');

    expect(
      await analyzeReleaseImpact({
        projectRoot: fixture.publisherRoot,
        branch: 'main',
        fromSha: fixture.sha,
        toSha: nextSha,
        policy: { ignoredPaths: ['docs/**', 'README.md'] },
      }),
    ).toEqual({
      decision: 'release',
      changedPaths: ['README.md', 'service.ts'],
    });
  });

  test('fails closed for an unavailable or unrelated boundary', async () => {
    const fixture = await createReleaseFixture();
    await expect(
      analyzeReleaseImpact({
        projectRoot: fixture.publisherRoot,
        branch: 'main',
        fromSha: 'f'.repeat(40),
        toSha: fixture.sha,
        policy: { ignoredPaths: ['docs/**'] },
      }),
    ).rejects.toThrow('Impact boundary commit is unavailable');
  });
});
