import path from 'node:path';
import { runResidentNodeReadService } from '../../src/node/resident/node-read-run.ts';

/*
 * A resident whose snapshot read the shutdown cannot end: `closing` never answers,
 * `exiting` answers but leaves a timer behind that nothing owns. Either way the
 * event loop does not run dry, which is what the stop watchdog is for. `blocked`
 * first holds the whole loop for `blockMs`, so a signal waits before anything
 * can notice it, and then never answers either.
 */
const [root, mode, watchdog, blockMs] = process.argv.slice(2);
if (
  !root ||
  (mode !== 'closing' && mode !== 'exiting' && mode !== 'blocked' && mode !== 'recovered')
)
  throw new Error('fixture root and mode required');
const unused = async () => {
  throw new Error('unused read handler');
};
process.exitCode = await runResidentNodeReadService(
  {
    socketPath: path.join(root, 'resident.sock'),
    handlers: {
      snapshot: async () => {
        if (mode === 'blocked' || mode === 'recovered') {
          const until = performance.now() + Number(blockMs);
          while (performance.now() < until) {}
        }
        if (mode === 'recovered') {
          // sleeps: a handler that answers late, after the loop has recovered from its stall.
          await Bun.sleep(300);
          return unused();
        }
        if (mode !== 'exiting')
          return new Promise<never>(() => setInterval(() => {}, 60_000));
        setInterval(() => {}, 60_000);
        return unused();
      },
      failures: unused,
      targets: unused,
      observations: unused,
      plane: unused,
      ports: unused,
      routes: unused,
      databases: unused,
      publications: unused,
      receipt: unused,
      log: unused,
    },
  },
  { watchdogMs: Number(watchdog) },
);
