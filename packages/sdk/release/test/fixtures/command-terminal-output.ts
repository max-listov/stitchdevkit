import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../../src/engine/command.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../../src/engine/stage-log.ts';

/*
 * One command through the engine tee, in its own process, so the assertions
 * read the real fd 1 and fd 2 rather than an injected sink.
 *
 * `hold-node-stream` builds Bun's `process.stdout` shim before the run. That is
 * not decoration either: building it dups fd 1, sets O_NONBLOCK on the shared
 * open file description and registers the dup with epoll, and every other
 * writer to that descriptor inherits the non-blocking flag.
 */
const mode = Bun.argv[2] ?? 'plain';
const burst = Number(Bun.argv[3] ?? '0');
const logFile = mode === 'binary-stage' ? Bun.argv[3] : undefined;
const log = logFile ? new StageLog(logFile, []) : undefined;
if (log) activateStageLog(log);

if (mode === 'hold-node-stream') process.stdout.write('holder-line\n');

/*
 * The engine echoes the command line it is about to run, so a marker spelled in
 * the child's source would appear on stdout before the child ever writes it and
 * the assertion would pass without any tee at all. The markers travel base64 to
 * keep the echo and the delivered bytes distinguishable.
 */
const encoded = (text: string): string => `Buffer.from('${btoa(text)}', 'base64')`;

const emit = mode.startsWith('binary')
  ? 'await Bun.write(Bun.stdout,new Uint8Array([0,128,255,226]));await Bun.write(Bun.stderr,new Uint8Array([0,128,255,226]));'
  : [
      `await Bun.write(Bun.stderr, ${encoded('ERR-ALPHA\n')});`,
      `await Bun.write(Bun.stdout, ${encoded('OUT-ALPHA\n')});`,
      burst > 0
        ? `await Bun.write(Bun.stdout, new Uint8Array(${burst}).fill(120));`
        : 'await Bun.sleep(0);',
      `await Bun.write(Bun.stdout, ${encoded('\nOUT-OMEGA\n')});`,
      `await Bun.write(Bun.stderr, ${encoded('ERR-OMEGA\n')});`,
    ].join('\n');

try {
  await runStageCommand({
    command: process.execPath,
    args: ['-e', emit],
    cwd: process.cwd(),
    preserveFailureOutput: true,
    descendants: 'terminate-after-leader',
    output: 'operator',
    ...(mode === 'binary-signal'
      ? { signal: new AbortController().signal }
      : mode === 'binary-bounded'
        ? { timeoutMs: 1000, maxOutputBytes: 8 }
        : { timeoutMs: STAGE_COMMAND_CEILING_MS }),
  });
} finally {
  deactivateStageLog();
  await log?.flush();
}
