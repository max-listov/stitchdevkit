import assert from 'node:assert/strict';
import { cp, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../../src/publication/observation.ts';
import { PublicationRunsPageSchema } from '../../src/publication/observation-contract.ts';
import { readPublicationRuns } from '../../src/publication/runs-read.ts';

const occurredAt = '2026-10-10T10:00:00.000Z';

type ImportedTransition = {
  eventId: string;
  ownerCursor: string;
  transitionOrdinal: number;
};

function declaration(invocationId: string, version: string): PublicationRunDeclaration {
  return {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'example-project',
      registry: 'example-registry',
      packageName: 'example-package',
    },
    invocationId,
    sha: 'a'.repeat(40),
    version,
    plannedStages: ['publish'],
  };
}

const root = path.resolve('saved-journal');
const initial = await readPublicationRuns({ root, cursor: null, strict: true });
assert.deepEqual(initial, {
  status: 'ok',
  schema: 'publication-runs/v2',
  runs: [],
  nextCursor: null,
  recordsRead: 0,
  complete: true,
});

const a = declaration('a0000000-0000-4000-8000-000000000001', '1.0.0');
const b = declaration('a0000000-0000-4000-8000-000000000002', '2.0.0');
const expected: ImportedTransition[] = [];
const transitions: [PublicationRunDeclaration, 'running' | 'verified'][] = [
  [a, 'running'],
  [b, 'running'],
  [a, 'verified'],
];
for (const [run, state] of transitions) {
  const record = await appendPublicationEvent({
    root,
    run,
    transition: { state, stage: 'publish', transitionOrdinal: 1, occurredAt },
  });
  expected.push({
    eventId: record.eventId,
    ownerCursor: record.cursor,
    transitionOrdinal: 1,
  });
}

const imported = new Map<string, ImportedTransition>();
let checkpoint: string | null = null;
for (const limit of [1, 2]) {
  const page = PublicationRunsPageSchema.parse(
    await readPublicationRuns({ root, cursor: checkpoint, limit, strict: true }),
  );
  assert.equal(page.status, 'ok');
  for (const run of page.runs) {
    for (const { eventId, ownerCursor, transitionOrdinal } of run.stages) {
      imported.set(eventId, { eventId, ownerCursor, transitionOrdinal });
    }
  }
  checkpoint = page.nextCursor;
}
assert.deepEqual([...imported.values()], expected);
assert.ok(checkpoint?.startsWith('v2-'));

const recovered = path.resolve('recovered-journal');
await cp(root, recovered, { recursive: true });
const sameHead = await readPublicationRuns({
  root: recovered,
  cursor: checkpoint,
  strict: true,
});
assert.equal(sameHead.status, 'ok');
assert.equal(sameHead.complete, true);
assert.equal(sameHead.recordsRead, 0);
assert.equal(sameHead.nextCursor, checkpoint);

const entries = path.join(recovered, 'state/runtime/observation/entries');
const entry = (await readdir(entries)).sort().at(-1);
assert.ok(entry);
const lastRecord = path.join(entries, entry);
const original = JSON.parse(await readFile(lastRecord, 'utf8'));
await writeFile(lastRecord, JSON.stringify({ ...original, restoredField: 'changed' }));
const changed = await readPublicationRuns({
  root: recovered,
  cursor: checkpoint,
  strict: true,
});
assert.equal(changed.status, 'cursor-reset');
assert.equal(changed.reason, 'anchor-changed');
await unlink(lastRecord);
const reset = await readPublicationRuns({
  root: recovered,
  cursor: checkpoint,
  strict: true,
});
assert.equal(reset.status, 'cursor-reset');
assert.equal(reset.reason, 'ahead-of-head');
const recoveredPrefix = await readPublicationRuns({
  root: recovered,
  cursor: null,
  strict: true,
});
assert.equal(recoveredPrefix.status, 'ok');
assert.deepEqual(
  recoveredPrefix.runs.flatMap((run) => run.stages.map((stage) => stage.eventId)),
  expected.slice(0, -1).map((record) => record.eventId),
);

const replay = await readPublicationRuns({ root, cursor: null, limit: 8, strict: true });
assert.equal(replay.status, 'ok');
assert.deepEqual(
  replay.runs
    .flatMap((run) => run.stages)
    .map((stage) => stage.eventId)
    .sort(),
  expected.map((record) => record.eventId).sort(),
);
for (const { eventId, ownerCursor, transitionOrdinal } of replay.runs.flatMap(
  (run) => run.stages,
))
  imported.set(eventId, { eventId, ownerCursor, transitionOrdinal });
assert.deepEqual(
  [...imported.values()].sort((a, b) => a.ownerCursor.localeCompare(b.ownerCursor)),
  expected,
);
console.log(
  JSON.stringify({
    checkpoint,
    verdict:
      'publication replay: empty, continued, recovered, truncated and deduplicated',
  }),
);
