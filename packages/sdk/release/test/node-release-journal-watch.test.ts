import { expect, test } from 'bun:test';
import { pathWatchNameMatches } from '../../src/path-watch.ts';

test('atomic rename source names wake the journal but locks and unrelated writes do not', () => {
  for (const name of [
    'index.json',
    'index.json.123.uuid.tmp',
    '.index.json.random.tmp',
  ]) {
    expect(pathWatchNameMatches('index.json', name)).toBe(true);
  }
  for (const name of [
    '.index.lock',
    'index.json.lock',
    'index.json.backup',
    'wakeup-ack.json',
    '.wakeup-ack.json.random.tmp',
    'other-index.json.123.tmp',
  ]) {
    expect(pathWatchNameMatches('index.json', name)).toBe(false);
  }
  expect(pathWatchNameMatches('catalog.json', '.catalog.json.random.tmp')).toBe(true);
  expect(pathWatchNameMatches('catalog.json', 'catalog.json.lock')).toBe(false);
});
