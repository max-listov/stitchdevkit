import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readLauncherProgress } from '../src/artifact/launcher-progress.ts';
import {
  activateStageLog,
  deactivateStageLog,
  recordEngineEvidence,
  StageLog,
} from '../src/engine/stage-log.ts';
import { RELEASE_PROGRESS_TEXT_MAX } from '../src/progress/progress-contract.ts';
import { renderReleaseProgress } from '../src/progress/progress-render.ts';
import { stageLogProgress } from '../src/progress/stage-progress.ts';

const tempRoot = temporaryRoots();

/*
 * A release that emitted an operator notice on the node wrote it to the attempt's stage log, and
 * the operator who ran the release from another machine saw only the stage's commands: the node
 * handed over structural entries and steps, and kept every other evidence line. The line the
 * operator must read first when activation fails (`↺ supervisor activation: restored previous
 * release`) was the one it could not see.
 */
test('what the engine said on the node reaches the operator watching from another machine', async () => {
  const root = await tempRoot('engine-said-');
  const file = path.join(root, 'attempt.log.jsonl');
  const log = new StageLog(file, ['private-value']);
  const finish = `⚠ supervisor activation: systemd serves this release, but stale units remain for web, worker, scheduler (cleanup refused: ${'x'.repeat(120)}); finish with: systemctl reset-failed`;
  activateStageLog(log);
  try {
    log.stageStarted('activate', 'Activate', 1);
    recordEngineEvidence(
      '⚠ supervisor activation: stopped predecessor web unit before starting this release',
    );
    log.evidence('a record for readers of the log, printed nowhere');
    recordEngineEvidence(
      JSON.stringify({ buildResources: 'declared' }),
      'build resources: declared by private-value',
    );
    recordEngineEvidence(finish);
    recordEngineEvidence(
      '↺ supervisor activation: restored web unit on previous release',
    );
  } finally {
    deactivateStageLog();
    await log.flush();
  }

  const { events } = await readLauncherProgress(file, 0);
  const lines = events
    .map((event) => renderReleaseProgress(stageLogProgress(event)))
    .filter((line) => line !== null);
  expect(lines).toEqual([
    '→ stage activate: Activate',
    '  activate ⚠ supervisor activation: stopped predecessor web unit before starting this release',
    '  activate build resources: declared by [redacted]',
    `  activate ${finish}`,
    '  activate ↺ supervisor activation: restored web unit on previous release',
  ]);
  expect(finish.length).toBeGreaterThan(160);
  expect(finish.length).toBeLessThanOrEqual(RELEASE_PROGRESS_TEXT_MAX);
  expect(lines.join('\n')).not.toContain('printed nowhere');
  expect(lines.join('\n')).not.toContain('private-value');
});
