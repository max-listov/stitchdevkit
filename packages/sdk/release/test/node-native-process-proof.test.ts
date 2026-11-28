import { expect, test } from 'bun:test';
import type { probeProcessOwner } from 'stitchkit/process';
import { assertNodeNativeProcessProof } from '../src/node/native-process-proof.ts';

test('native process evidence observes and matches the same live lifetime', async () => {
  await assertNodeNativeProcessProof();
});

test('unavailable backend refuses before a liveness-only fallback', async () => {
  const cause = new Error('native-backend-missing');
  let probes = 0;
  const error = await assertNodeNativeProcessProof({
    observe: async () => ({ state: 'unavailable', cause }),
    probe: async () => {
      probes++;
      return { identity: 'matched', liveness: 'alive' };
    },
  }).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error('expected unavailable backend');
  expect(error.message).toBe('node-native-process-proof-unavailable');
  expect(error.cause).toBe(cause);
  expect(probes).toBe(0);
});

const refusals: Array<Awaited<ReturnType<typeof probeProcessOwner>>['identity']> = [
  'reused-pid',
  'unavailable',
  'pid-gone',
];
test.each(refusals)(
  'a %s native lifetime cannot activate the candidate',
  async (identity) => {
    await expect(
      assertNodeNativeProcessProof({
        probe: async () => ({ identity, liveness: 'alive' }),
      }),
    ).rejects.toThrow('node-native-process-proof-refused');
  },
);
