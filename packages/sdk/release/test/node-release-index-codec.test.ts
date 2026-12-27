import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import { readState, writeState } from '../src/node/observation/release-state.ts';
import { IndexStateSchema } from '../src/node/observation/release-state-schema.ts';
import { assertIndexEncodingBounds } from '../src/node/release/index-budget.ts';
import {
  canonicalObservationIndex,
  parseObservationIndex,
} from '../src/node/release/index-codec.ts';
import { readReleaseWakeupHead } from '../src/node/release/wakeup-state.ts';
import { wakeupFixture } from './release-wakeup-fixture.ts';

const tempRoot = temporaryRoots();

async function retainedIndex() {
  const f = await wakeupFixture(tempRoot);
  await f.register();
  await f.append(1);
  await f.exporter.reconcile();
  const { state } = await readState(f.stateRoot);
  const first = state.records[0];
  if (!first) throw new Error('fixture event missing');
  state.records = Array.from({ length: 1000 }, () => first);
  return { ...f, state };
}

test('cold index decoding and canonical encoding yield while retaining exact schema and bytes', async () => {
  const f = await retainedIndex();
  let finished = false;
  const serviced = setImmediate().then(() => expect(finished).toBe(false));
  const parsed = await parseObservationIndex(f.state);
  finished = true;
  await serviced;
  expect(parsed).toEqual(IndexStateSchema.parse(f.state));
  expect(await canonicalObservationIndex(parsed)).toBe(canonicalJson(parsed));
  await writeState(f.stateRoot, parsed);
  expect(await readFile(path.join(f.stateRoot, 'index.json'), 'utf8')).toBe(
    `${canonicalJson(parsed)}\n`,
  );
  const head = await readReleaseWakeupHead(f.stateRoot);
  expect(head?.revision).toBe(
    canonicalDigest({ sequence: parsed.sequence, records: parsed.records }),
  );
});

test('unknown record fields are named, corrupt values refuse with their exact record path, and replacement is fresh', async () => {
  const f = await retainedIndex();
  const first = f.state.records[0];
  if (!first) throw new Error('fixture record missing');
  const file = path.join(f.stateRoot, 'index.json');
  await writeFile(
    file,
    JSON.stringify({ ...f.state, records: [{ ...first, futureKey: true }] }),
  );
  expect((await readState(f.stateRoot)).unknownKeys).toEqual(['records.0.futureKey']);
  await writeFile(
    file,
    JSON.stringify({ ...f.state, records: [{ ...first, dedupeKey: 42 }] }),
  );
  await expect(readState(f.stateRoot)).rejects.toThrow('dedupeKey');
  await expect(readState(f.stateRoot)).rejects.toThrow('records');
  f.state.sequence += 1;
  await writeState(f.stateRoot, f.state);
  expect((await readState(f.stateRoot)).state.sequence).toBe(f.state.sequence);
  expect(
    (await readState(f.stateRoot, { captureAcceptedProjections: true }))
      .acceptedProjections.size,
  ).toBe(1);
});

test('fragment encoding keeps the whole canonical node and depth budgets', async () => {
  const f = await retainedIndex();
  const first = f.state.records[0];
  if (!first) throw new Error('fixture event missing');
  const oversized = { ...f.state, records: Array.from({ length: 25_000 }, () => first) };
  expect(() => canonicalJson(oversized)).toThrow('more nodes than maxNodes');
  await expect(canonicalObservationIndex(oversized)).rejects.toThrow(
    'more nodes than maxNodes',
  );
  let deep: unknown = 0;
  for (let depth = 0; depth < 101; depth += 1) deep = { nested: deep };
  expect(() => canonicalJson(deep)).toThrow('nested deeper than maxDepth');
  await expect(assertIndexEncodingBounds(deep)).rejects.toThrow(
    'nested deeper than maxDepth',
  );
});
