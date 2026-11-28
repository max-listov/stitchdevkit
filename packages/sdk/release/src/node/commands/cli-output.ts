import { format } from 'node:util';

/**
 * A successful short-lived node command writes one complete document before exit.
 *
 * Bun may buffer `console.log` when stdout is a pipe. Assigning `process.exitCode`
 * after the command resolves does not prove that buffer reached the reader. The
 * installed multicall surface therefore owns stdout at its process boundary: each
 * line goes through `process.stdout.write` in order, and `flush` resolves only
 * once every write's callback has reported the bytes handed to the pipe.
 */
export function installCompleteNodeCliOutput(): { flush: () => Promise<void> } {
  let pending = Promise.resolve();
  let failure: unknown;
  console.log = (...values: unknown[]) => {
    const line = `${format(...values)}\n`;
    pending = pending
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            process.stdout.write(line, (error) => {
              if (error) reject(error);
              else resolve();
            });
          }),
      )
      .catch((error: unknown) => {
        failure = error;
      });
  };
  return {
    flush: async () => {
      await pending;
      if (failure) throw failure;
    },
  };
}
