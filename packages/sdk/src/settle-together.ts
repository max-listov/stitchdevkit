/**
 * Every branch of work done at once, returned only when all of them have ended, a failed one included.
 *
 * `Promise.all` answers at the first failure and leaves the others running. Work that holds a place of
 * the run (a compiler place) is then abandoned with the place taken: the test ends red, its worker
 * lives on, and every later compilation of the run waits for a place nobody gives back.
 */
export async function settleTogether<T extends readonly unknown[] | []>(
  branches: T,
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  await Promise.allSettled(branches);
  return await Promise.all(branches);
}
