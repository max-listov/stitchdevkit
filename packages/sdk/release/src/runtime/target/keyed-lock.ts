/** Effects under one key run one after another, in the order they asked; other keys do not wait. */
export function createKeyedLock() {
  const locks = new Map<string, Promise<void>>();
  return async function withLock<T>(key: string, effect: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    locks.set(key, chained);
    await previous;
    try {
      return await effect();
    } finally {
      release();
      if (locks.get(key) === chained) locks.delete(key);
    }
  };
}
