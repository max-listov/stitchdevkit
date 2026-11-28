import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout, PREWARM_MARKER_NAME } from '../src/engine/layout.ts';
import { removeInterruptedCandidates } from '../src/engine/stages/sync.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A deploy refused after the node had prewarmed its candidate left a worktree
 * whose only untracked file is the prewarm marker. The cleanup rightly ignores
 * that marker when it asks whether the candidate is clean — and then asked Git
 * to remove the worktree without `--force`, which Git refuses for exactly that
 * untracked file. Every later release of the project stopped at the same line.
 */

async function interruptedCandidate(extra?: string) {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  await mkdir(layout.releasesRoot, { recursive: true });
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'add', '--detach', layout.releaseRoot, fixture.sha],
    cwd: layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await writeFile(path.join(layout.releaseRoot, PREWARM_MARKER_NAME), '{}\n');
  if (extra) await writeFile(path.join(layout.releaseRoot, extra), 'not ours\n');
  return { fixture, layout };
}

describe('an interrupted prewarm leaves no stuck candidate', () => {
  test('a candidate holding only the prewarm marker is removed', async () => {
    const { fixture, layout } = await interruptedCandidate();
    expect(await removeInterruptedCandidates(fixture.options, layout)).toBe(1);
    expect(
      await Bun.file(path.join(layout.releaseRoot, PREWARM_MARKER_NAME)).exists(),
    ).toBe(false);
  });

  test('negative control: a foreign file still keeps the candidate and names it', async () => {
    const { fixture, layout } = await interruptedCandidate('stray.txt');
    await expect(removeInterruptedCandidates(fixture.options, layout)).rejects.toThrow(
      /Interrupted candidate is not clean[\s\S]*stray\.txt/,
    );
  });
});
