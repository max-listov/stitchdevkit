import { expect, test } from 'bun:test';
import { packedFixtureConsumer } from './fixtures/packed-fixture-consumer.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('the installed SDK replays the publication journal by its confirmed cursor and event IDs', async () => {
  const consumer = await packedFixtureConsumer({
    root: await tempRoot('publication-replay-'),
    name: 'publication-replay-consumer',
    fixtures: ['publication-replay-consumer.ts'],
    installTimeoutMs: 60_000,
  });
  const result = await requireProcess(
    [process.execPath, 'publication-replay-consumer.ts'],
    consumer,
  );
  const { verdict, checkpoint } = JSON.parse(result);
  expect(verdict).toBe(
    'publication replay: empty, continued, recovered, truncated and deduplicated',
  );
  expect(checkpoint).toMatch(/^v2-/);
  const restarted = await requireProcess(
    [
      process.execPath,
      '-e',
      `import { readPublicationRuns } from 'stitchdevkit/release';
const page = await readPublicationRuns({ root: 'saved-journal', cursor: process.argv[1], strict: true });
console.log(JSON.stringify(page));`,
      checkpoint,
    ],
    consumer,
  );
  expect(JSON.parse(restarted)).toEqual({
    status: 'ok',
    schema: 'publication-runs/v2',
    runs: [],
    nextCursor: checkpoint,
    recordsRead: 0,
    complete: true,
  });
}, 120_000);
