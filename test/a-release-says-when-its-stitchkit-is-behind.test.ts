import { expect, test } from 'bun:test';
import { stitchKitNotice } from '../scripts/release/stitchkit-latest.ts';

test('a release that ships an older StitchKit says so, and the latest one is silent', async () => {
  expect(await stitchKitNotice(async () => '0.150.1', '0.150.0')).toStartWith(
    'stitchkit-behind-latest: this release ships StitchKit 0.150.0',
  );
  expect(await stitchKitNotice(async () => '0.150.1', '0.150.1')).toBeNull();
});

test('a registry that does not answer is named and is not read as the latest', async () => {
  const unanswered = async () => {
    throw new Error('the registry answered 503');
  };
  expect(await stitchKitNotice(unanswered, '0.150.1')).toBe(
    'stitchkit-latest-unreadable: the registry answered 503',
  );
});
