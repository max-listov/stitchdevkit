import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  CONSUMER_BREAKING_CHANGES_FILE,
  consumerChangesBetween,
  describeConsumerChanges,
  readConsumerChanges,
} from '../src/consumer-update/breaking-changes.ts';
import { presentConsumerUpdate } from '../src/consumer-update/cli.ts';

const tempRoot = temporaryRoots();
const REGISTER = path.join(import.meta.dir, '../..', CONSUMER_BREAKING_CHANGES_FILE);

const FIXTURE = [
  '# Consumer breaking changes',
  '',
  'Preamble.',
  '',
  '## 1.0.2 → 1.0.3',
  '',
  'Nothing breaks. Only a fix.',
  '',
  '## 1.0.1 → 1.0.2',
  '',
  'Rename `a` to `b`.',
  '',
  '## 1.0.0 → 1.0.1',
  '',
  'Drop `c`.',
  '',
].join('\n');

/*
 * The register is prose, and what an entry means is for the operator to read: the reader selects by
 * version only, so an entry that says nothing breaks, in any language, is shown as written.
 */
test('the entries between the installed version and the target are selected by version, never by their words', () => {
  expect(consumerChangesBetween(FIXTURE, '1.0.0', '1.0.3')).toEqual([
    { from: '1.0.2', to: '1.0.3', text: 'Nothing breaks. Only a fix.' },
    { from: '1.0.1', to: '1.0.2', text: 'Rename `a` to `b`.' },
    { from: '1.0.0', to: '1.0.1', text: 'Drop `c`.' },
  ]);
  expect(consumerChangesBetween(FIXTURE, '1.0.1', '1.0.1')).toEqual([]);
  expect(consumerChangesBetween(FIXTURE, '1.0.2', '1.0.3')).toEqual([
    { from: '1.0.2', to: '1.0.3', text: 'Nothing breaks. Only a fix.' },
  ]);
  expect(consumerChangesBetween(FIXTURE, null, '1.0.3')).toEqual([]);
  // The sentence the register once opened with to say nothing breaks, built from its code points.
  const nothingBreaks = String.fromCodePoint(
    0x41b,
    0x43e,
    0x43c,
    0x430,
    0x44e,
    0x449,
    0x438,
    0x445,
    0x20,
    0x438,
    0x437,
    0x43c,
    0x435,
    0x43d,
    0x435,
    0x43d,
    0x438,
    0x439,
    0x20,
    0x43d,
    0x435,
    0x442,
    0x2e,
  );
  expect(
    consumerChangesBetween(
      FIXTURE.replace('Nothing breaks.', nothingBreaks),
      '1.0.2',
      '1.0.3',
    ).map((entry) => entry.to),
  ).toEqual(['1.0.3']);
});

test('the operator reads the route and each entry, or that the register names none', () => {
  expect(
    describeConsumerChanges({
      installed: '1.0.1',
      target: '1.0.3',
      entries: [{ from: '1.0.1', to: '1.0.2', text: 'Rename `a` to `b`.' }],
    }),
  ).toBe(
    '1.0.1 → 1.0.3: what the register says changes\n\n## 1.0.1 → 1.0.2\n\nRename `a` to `b`.',
  );
  expect(
    describeConsumerChanges({ installed: '1.0.2', target: '1.0.3', entries: [] }),
  ).toBe('1.0.2 → 1.0.3: the register names no change');
  expect(
    describeConsumerChanges({ installed: '1.0.2', target: '1.0.3', entries: null }),
  ).toContain('ships no register of consumer changes; CONSUMER_BREAKING_CHANGES.md');
  expect(describeConsumerChanges({ installed: null, target: '1.0.3', entries: [] })).toBe(
    'not installed → 1.0.3: first installation',
  );
});

test('a package without the register says so, and one with it is read from its root', async () => {
  const root = await tempRoot('consumer-changes-');
  expect(
    await readConsumerChanges({ packageRoot: root, installed: '1.0.0', target: '1.0.3' }),
  ).toEqual({ installed: '1.0.0', target: '1.0.3', entries: null });
  await writeFile(path.join(root, CONSUMER_BREAKING_CHANGES_FILE), FIXTURE);
  expect(
    (
      await readConsumerChanges({
        packageRoot: root,
        installed: '1.0.1',
        target: '1.0.3',
      })
    ).entries,
  ).toEqual([
    { from: '1.0.2', to: '1.0.3', text: 'Nothing breaks. Only a fix.' },
    { from: '1.0.1', to: '1.0.2', text: 'Rename `a` to `b`.' },
  ]);
});

test('the shipped register tells a consumer on 0.292.0 that 0.293.1 renames the package to stitchdevkit', async () => {
  const entries = consumerChangesBetween(
    await readFile(REGISTER, 'utf8'),
    '0.292.0',
    '0.293.1',
  );
  expect(entries.map((entry) => entry.to)).toContain('0.293.1');
  expect(entries.find((entry) => entry.to === '0.293.1')?.text).toContain('stitchdevkit');
});

test('the operator reads the update, then the route and each entry on its own lines', () => {
  const printed = presentConsumerUpdate({
    schema: 'consumer-update-run/v1',
    status: 'dry-run',
    consumerRoot: '/srv/consumer',
    issuer: null,
    launchId: null,
    workerPid: null,
    suite: { version: '1.0.3', sourceSha: 'a'.repeat(40), suiteDigest: 'b'.repeat(64) },
    changes: {
      installed: '1.0.1',
      target: '1.0.3',
      entries: [
        { from: '1.0.1', to: '1.0.2', text: 'Rename `a` to `b`.\nThen run it again.' },
      ],
    },
    outcome: null,
    exitCode: 0,
    detail: 'verified target preview completed without issuer admission',
    elapsedMs: 1,
  });
  expect(printed).toBe(
    'dry-run · 1.0.3\nverified target preview completed without issuer admission\n1.0.1 → 1.0.3: what the register says changes\n\n## 1.0.1 → 1.0.2\n\nRename `a` to `b`.\nThen run it again.\n',
  );
});
