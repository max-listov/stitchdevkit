import { expect, test } from 'bun:test';
import { issuerRefusalDetail } from '../src/consumer-update/issuer-refusal.ts';

const denied = (refusal: 'policy' | 'request' | 'none', code = 'denied') => ({
  outcome: {
    status: 'failure',
    code,
    delivery: 'not-dispatched',
    refusal,
    retryAfterMs: null,
    transportCause: null,
  },
});
const sees = { selfNode: 'dev', visibleNodes: ['edge', 'dev', 'prod'] };

test('a policy refusal for a name the machine does not see names the Wire nodes it does see', () => {
  const detail = issuerRefusalDetail(denied('policy'), {
    issuer: 'node-issuer-a',
    ...sees,
  });
  expect(detail).toContain('consumer-update-issuer-unknown: "node-issuer-a"');
  expect(detail).toContain('this machine is "dev"');
  expect(detail).toContain('dev, edge, prod');
});

test('a policy refusal for this machine or for a node it sees is left as it is', () => {
  expect(issuerRefusalDetail(denied('policy'), { issuer: 'dev', ...sees })).toBeNull();
  expect(issuerRefusalDetail(denied('policy'), { issuer: 'prod', ...sees })).toBeNull();
});

test('only a policy denial is explained: a request refusal, another code or another error is not', () => {
  const unknown = { issuer: 'node-issuer-a', ...sees };
  expect(issuerRefusalDetail(denied('request'), unknown)).toBeNull();
  expect(issuerRefusalDetail(denied('policy', 'offline'), unknown)).toBeNull();
  expect(issuerRefusalDetail(new Error('Wire service denied'), unknown)).toBeNull();
});

const unsupported = denied('none', 'unsupported');

test('a node the machine sees that offers no authority service is named as the wrong node, with the origin host’s node', () => {
  const detail = issuerRefusalDetail(unsupported, {
    issuer: 'zeta',
    selfNode: 'zeta',
    visibleNodes: ['zeta', 'alpha', 'prod'],
    originHost: 'ALPHA',
  });
  expect(detail).toContain('consumer-update-issuer-without-authority: "zeta"');
  expect(detail).toContain('takes its releases from "ALPHA"');
  expect(detail).toContain('Wire node here is "alpha": pass it as --issuer');
});

test('with no origin host or no matching node the refusal lists the nodes instead of guessing one', () => {
  const none = issuerRefusalDetail(unsupported, {
    issuer: 'zeta',
    selfNode: 'zeta',
    visibleNodes: ['zeta', 'alpha'],
    originHost: null,
  });
  expect(none).toContain('names no origin host');
  expect(none).toContain('alpha, zeta');
  const other = issuerRefusalDetail(unsupported, {
    issuer: 'zeta',
    selfNode: 'zeta',
    visibleNodes: ['zeta', 'edge'],
    originHost: 'ALPHA',
  });
  expect(other).toContain('the Wire nodes it sees: edge, zeta');
});

test('an unsupported answer that dispatched something, or any other code, is not explained here', () => {
  expect(
    issuerRefusalDetail(denied('policy', 'unsupported'), {
      issuer: 'zeta',
      selfNode: 'zeta',
      visibleNodes: ['zeta'],
    }),
  ).toBeNull();
});
