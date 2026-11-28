import {
  type runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

type StageCommandInput = Parameters<typeof runStageCommand>[0];

/** The bounded question every PM2 adapter asks: what does the daemon run now; a non-zero exit is the caller's failure. */
export function pm2JlistCommand(input: {
  cwd: string;
  env: NonNullable<StageCommandInput['env']>;
}): StageCommandInput {
  return {
    command: 'pm2',
    args: ['jlist'],
    cwd: input.cwd,
    env: input.env,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  };
}
