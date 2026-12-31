import { runBatchCli } from '../../src/run/batch-cli.ts';

/** `devkit batch` in a process of its own, as a session starts it. */
process.exit(
  await runBatchCli(Bun.argv.slice(2), {
    cwd: process.cwd(),
    environment: Bun.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  }),
);
