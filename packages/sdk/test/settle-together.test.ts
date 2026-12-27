import { expect, test } from 'bun:test';
import { settleTogether } from '../src/settle-together.ts';

test('a failure is answered only after the other branches have ended, with the first failure as its reason', async () => {
  const { promise: held, resolve: release } = Promise.withResolvers<string>();
  let ended = false;
  let answered = false;
  const work = settleTogether([
    Promise.reject(new Error('this branch failed')),
    held.then(() => {
      ended = true;
    }),
  ]).catch((error: unknown) => {
    answered = true;
    return error;
  });
  await Promise.resolve();
  expect(answered).toBe(false);
  release('the place goes back');
  expect(await work).toEqual(new Error('this branch failed'));
  expect(ended).toBe(true);
});

test('the answers keep the order and the types of the branches', async () => {
  const [name, count] = await settleTogether([Promise.resolve('a'), Promise.resolve(2)]);
  expect(name.toUpperCase()).toBe('A');
  expect(count + 1).toBe(3);
});
