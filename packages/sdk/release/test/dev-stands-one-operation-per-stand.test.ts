import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withDevStandLock } from '../src/node/dev-stands/policy-store.ts';

/*
 * Park, wake, pin, unpin and extend are one operation at a time on one stand. One that arrives
 * while another holds the stand queues for it, and is told the stand is busy when the queue runs
 * out — in the words of this domain, not as a lock that timed out.
 */

const tempRoot = temporaryRoots();

test('an operation that cannot take the stand in time is refused as stand-busy', async () => {
  const stateRoot = await tempRoot('dev-stands-busy-');
  let releaseHolder: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  let holderEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    holderEntered = resolve;
  });
  const holder = withDevStandLock(stateRoot, 'demo-stand', async () => {
    holderEntered?.();
    await held;
    return 'parked';
  });
  await entered;

  let ran = false;
  await expect(
    withDevStandLock(
      stateRoot,
      'demo-stand',
      async () => {
        ran = true;
      },
      50,
    ),
  ).rejects.toMatchObject({ code: 'stand-busy', name: 'DevStandError' });
  expect(ran).toBe(false);

  /* Another stand is not held by this one. */
  expect(await withDevStandLock(stateRoot, 'other-stand', async () => 'free', 50)).toBe(
    'free',
  );

  releaseHolder?.();
  expect(await holder).toBe('parked');
  expect(await withDevStandLock(stateRoot, 'demo-stand', async () => 'next', 50)).toBe(
    'next',
  );
});
