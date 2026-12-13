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
 * A release that moved a service from PM2 to systemd printed `⚠ supervisor handoff: stopped … in
 * PM2` on the node and wrote it to the attempt's stage log, and the operator who ran the release
 * from another machine saw only the stage's commands: the node handed over structural entries and
 * steps, and kept every other evidence line. The line the operator must read first when activation
 * fails (`↺ supervisor handoff: started … again in PM2`) was the one it could not see.
 */
test('what the engine said on the node reaches the operator watching from another machine', async () => {
  const root = await tempRoot('engine-said-');
  const file = path.join(root, 'attempt.log.jsonl');
  const log = new StageLog(file, ['private-value']);
  const finish = `⚠ supervisor handoff: systemd serves this release, but PM2 still lists web, worker, scheduler (pm2 save refused: ${'x'.repeat(120)}); finish with: pm2 delete web worker scheduler && pm2 save --force`;
  activateStageLog(log);
  try {
    log.stageStarted('activate', 'Activate', 1);
    recordEngineEvidence(
      '⚠ supervisor handoff: stopped web in PM2 before systemd starts this release',
    );
    log.evidence('a record for readers of the log, printed nowhere');
    recordEngineEvidence(
      JSON.stringify({ buildResources: 'declared' }),
      'build resources: declared by private-value',
    );
    recordEngineEvidence(finish);
    recordEngineEvidence('↺ supervisor handoff: started web again in PM2');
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
    '  activate ⚠ supervisor handoff: stopped web in PM2 before systemd starts this release',
    '  activate build resources: declared by [redacted]',
    `  activate ${finish}`,
    '  activate ↺ supervisor handoff: started web again in PM2',
  ]);
  expect(finish.length).toBeGreaterThan(160);
  expect(finish.length).toBeLessThanOrEqual(RELEASE_PROGRESS_TEXT_MAX);
  expect(lines.join('\n')).not.toContain('printed nowhere');
  expect(lines.join('\n')).not.toContain('private-value');
});
