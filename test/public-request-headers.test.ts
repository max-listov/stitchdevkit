import { expect, test } from 'bun:test';
import { packedFixtureConsumer } from './fixtures/packed-fixture-consumer.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('fresh archive installation exposes typed request headers through all four public probes', async () => {
  const root = await tempRoot('public-probe-headers-');
  const consumer = await packedFixtureConsumer({
    root,
    name: 'probe-consumer',
    fixtures: ['portable-project.ts', 'probe-context.ts', 'request-headers-consumer.ts'],
    installTimeoutMs: 60_000,
  });
  const result = await requireProcess(
    [process.execPath, 'request-headers-consumer.ts'],
    consumer,
  );
  expect(result).toContain(
    'public headers: HTTP JSON MCP Engine.IO positive/negative controls passed',
  );
}, 120_000);
