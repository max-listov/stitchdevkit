import { expect, test } from 'bun:test';
import { consumerUpdateIssuer } from '../src/consumer-update/run-launch.ts';

/* The issuer is a fact of the machine, stated once beside its origin profile, and named on the command line only for another. */
test("the issuer is the one named, else the one written beside the origin profile, else the machine's own node", () => {
  expect(consumerUpdateIssuer({ named: 'other', profile: 'node-a', own: 'node-b' })).toBe(
    'other',
  );
  expect(consumerUpdateIssuer({ named: null, profile: 'node-a', own: 'node-b' })).toBe(
    'node-a',
  );
  expect(consumerUpdateIssuer({ named: null, profile: null, own: 'node-b' })).toBe(
    'node-b',
  );
});
