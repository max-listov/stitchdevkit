import { expect, test } from 'bun:test';
import { CompatibleNodeMemoryPauseSnapshotSchema } from 'stitchdevkit/release/read-only';
import {
  appendPauseHistory,
  type NodeMemoryPauseHistoryEntry,
  type NodeMemoryPauseOutcome,
} from '../src/node/memory/pause-history.ts';
import { runNodeStandPausesRead } from '../src/node/memory/stand-pauses-read-cli.ts';
import { createIsolatedManagedNode } from './stand-pauses-cli-harness.ts';

/*
 * An observer parses what `node-stand-pauses-read --json` writes with the reader the package
 * publishes for it. The two were once declared apart: the reader expected `stands: string[]`,
 * `returnedAt` and `recordedAt` in each history record while the command wrote
 * `stands: [{ name, reason }]`, `endedAt` and `interrupted`, so every real answer with a history
 * was refused. Both now come from one declaration, and this reads the command's own output.
 */
test('the published reader parses the history the node writes, with every outcome', async () => {
  const node = await createIsolatedManagedNode();
  const nowMs = Date.now();
  const outcomes: readonly NodeMemoryPauseOutcome[] = [
    'returned',
    'started-again',
    'left-down',
    'started-externally',
  ];
  await appendPauseHistory(
    node.recordsDirectory,
    outcomes.map(
      (outcome, index): NodeMemoryPauseHistoryEntry => ({
        schema: 'release-memory-pause-history/v1',
        pid: 41_000 + index,
        admissionId: null,
        label: `run-${outcome}`,
        project: 'demo-app',
        kind: 'gate',
        stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
        pausedAt: new Date(nowMs - 60_000 - index).toISOString(),
        endedAt: new Date(nowMs - 30_000 - index).toISOString(),
        interrupted: outcome === 'left-down',
        outcome,
        detail: outcome === 'left-down' ? 'the unit did not start again' : null,
      }),
    ),
    { nowMs },
  );
  const written: string[] = [];
  expect(
    await runNodeStandPausesRead({
      args: ['--json', '--hours', '1'],
      profileFile: node.profileFile,
      write: (text) => written.push(text),
    }),
  ).toBe(0);
  const parsed = CompatibleNodeMemoryPauseSnapshotSchema.safeParse(
    JSON.parse(written.join('')),
  );
  if (!parsed.success) throw new Error(parsed.error.message);
  if (parsed.data.status !== 'ok') throw new Error(`status ${parsed.data.status}`);
  expect(parsed.data.history.map((entry) => entry.outcome).sort()).toEqual(
    [...outcomes].sort(),
  );
  expect(parsed.data.history[0]?.stands).toEqual([
    { name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' },
  ]);
  expect(parsed.data.history.find((entry) => entry.interrupted)?.label).toBe(
    'run-left-down',
  );
});
