import { expect, test } from 'bun:test';
import workspace from '../package.json';
import sdk from '../packages/sdk/package.json';
import { biomeLatestVerdict } from '../scripts/biome-latest.ts';

const peer = '~2.6.2';

test('the presets proved on the latest Biome pass, and say the range they accept', () => {
  expect(biomeLatestVerdict({ pinned: '2.6.3', peer, latest: '2.6.3' })).toEqual({
    ok: true,
    line: "✓ Biome 2.6.3 is the registry's latest; the presets are proved on it and accept ~2.6.2",
  });
});

test('a newer patch is a pin to move, and the refusal carries the command', () => {
  const verdict = biomeLatestVerdict({ pinned: '2.6.3', peer, latest: '2.6.4' });
  expect(verdict.ok).toBe(false);
  expect(verdict.line).toStartWith('biome-behind-latest:');
  expect(verdict.line).toContain('bun add -d -E @biomejs/biome@2.6.4');
});

test('a newer minor is outside the presets on purpose and is never a bump', () => {
  const verdict = biomeLatestVerdict({ pinned: '2.6.3', peer, latest: '2.7.0' });
  expect(verdict.ok).toBe(false);
  expect(verdict.line).toStartWith('biome-minor-outside-presets:');
  expect(verdict.line).not.toContain('bun add');
});

test('a pin the peer refuses, or one ahead of the registry, is named', () => {
  expect(
    biomeLatestVerdict({ pinned: '2.5.15', peer, latest: '2.5.15' }).line,
  ).toStartWith('biome-pin-outside-peer:');
  expect(biomeLatestVerdict({ pinned: '2.6.4', peer, latest: '2.6.3' }).line).toStartWith(
    'biome-ahead-of-latest:',
  );
});

test('the workspace pin is one the declared peer accepts', () => {
  expect(
    Bun.semver.satisfies(
      workspace.devDependencies['@biomejs/biome'],
      sdk.peerDependencies['@biomejs/biome'],
    ),
  ).toBe(true);
});
