import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { strayStateIn } from '../src/engine/candidate-state.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { clearActiveReleaseControl } from '../src/engine/control.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { openReleaseRun, type ReleaseRunContext } from '../src/engine/run/context.ts';
import { finishStageLog, runStage } from '../src/engine/run/stage-runner.ts';
import { activateStageLog, deactivateStageLog } from '../src/engine/stage-log.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A release's tests wrote their spool into the candidate's `logs`, a declared state directory.
 * The release was refused at `build`, when it bound its state, and the verdict named the build
 * command (exit 0) as the last one. The version had been named and tagged by then. Each stage that
 * runs commands in the candidate is checked when it ends, and the refusal names that stage.
 */
async function candidateRun(): Promise<ReleaseRunContext> {
  const fixture = await createReleaseFixture();
  const run = await openReleaseRun(
    ReleaseOptionsSchema.parse({ ...fixture.options, command: 'prewarm' }),
  );
  const root = run.layout.releaseRoot;
  await mkdir(path.join(root, 'data'), { recursive: true });
  await writeFile(path.join(root, 'data', 'seed.json'), '{}\n');
  await git(root, 'init', '-q');
  await git(root, 'add', 'data/seed.json');
  return {
    ...run,
    plannedStages: ['database-gates', 'database-gates', 'build'],
  };
}

const writeInto = (root: string, directory: string) =>
  runStageCommand({
    command: process.execPath,
    args: [
      '-e',
      `require('node:fs').mkdirSync(${JSON.stringify(path.join(root, directory))}, { recursive: true })`,
    ],
    cwd: root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });

test('a declared state directory a gate writes into the candidate is refused by the stage that ran it', async () => {
  const run = await candidateRun();
  const root = run.layout.releaseRoot;
  if (run.stageLog) activateStageLog(run.stageLog);
  try {
    /* The control: a gate that writes nothing, and the shipped `data` the binding judges by its own name. */
    await runStage(run, 'database-gates', 'Gates', () => writeInto(root, 'tmp-output'));
    expect(await strayStateIn(run.layout)).toEqual([]);

    await expect(
      runStage(run, 'database-gates', 'Gates', () => writeInto(root, 'logs')),
    ).rejects.toThrow(
      /^Declared state directory logs appeared in the candidate during stage database-gates, which ran `.+mkdirSync.+`; it is declared state, and a command run in the candidate writes state under the root the release gives it in DEVKIT_RELEASE_STATE_ROOT/,
    );
    expect(await strayStateIn(run.layout)).toEqual(['logs']);

    /* Already there when the stage began: not the stage's doing, so not refused under its name. */
    await runStage(run, 'build', 'Build', async () => {});
  } finally {
    deactivateStageLog();
    await finishStageLog(run);
    await clearActiveReleaseControl(run.layout, run.activeControl);
  }
});
