import { expect } from 'bun:test';
import { testRequiring } from '../../../../../test/fixtures/native-required.ts';

testRequiring('a capability no host has')('needs the impossible', () => {
  expect(true).toBe(true);
});
testRequiring(null)('needs nothing', () => {
  expect(true).toBe(true);
});
