import { expect, test } from 'bun:test';
import { deliveryStages } from '../scripts/dev-delivery/stage-report.ts';
import { until } from './fixtures/until.ts';

test('a delivery names its stage, says that it goes on, and is quiet once it ends', async () => {
  const lines: string[] = [];
  const stages = deliveryStages((line) => lines.push(line), 5);
  stages.onStage('compile', 'started');
  expect(lines).toEqual(['→ compile: the package and its dependencies']);
  await until(() => lines.length >= 3);
  expect(lines[1]).toBe('→ compile: still going, 0 s');
  stages.onStage('compile', 'completed');
  expect(lines.at(-1)).toBe('→ compile: ended after 0 s');

  /* A stage that failed never says that it ended: the delivery stops the clock itself. */
  stages.onStage('install', 'started');
  stages.stop();
  const said = lines.length;
  // sleeps: ten times the interval, in which a clock left running would have spoken.
  await Bun.sleep(50);
  expect(lines).toHaveLength(said);
});
