import { expect, test } from 'bun:test';
import { assertInsideNativeLane } from './fixtures/linux-cgroup.ts';
import { NATIVE_LANE_ENVIRONMENT } from './fixtures/native-required.ts';

test('a native fixture outside the native lane refuses and names the bounded way to run it', () => {
  expect(() => assertInsideNativeLane({})).toThrow(
    /native-fixture-outside-native-lane: .*bun run test:native <file>/,
  );
  expect(() => assertInsideNativeLane({ [NATIVE_LANE_ENVIRONMENT]: '0' })).toThrow(
    /native-fixture-outside-native-lane/,
  );
});

test('inside the native lane the fixture starts', () => {
  assertInsideNativeLane({ [NATIVE_LANE_ENVIRONMENT]: '1' });
});
