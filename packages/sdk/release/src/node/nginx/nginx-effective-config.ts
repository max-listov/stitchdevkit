import { runStageCommand } from '../../engine/command.ts';

/** What `nginx -T` may take and print before the read is refused (the engine's capture bounds, named). */
const NGINX_DUMP_TIMEOUT_MS = 60_000;
const NGINX_DUMP_MAX_OUTPUT_BYTES = 1_048_576;

export type NginxEffectiveConfig =
  | { status: 'ok'; text: string }
  | { status: 'unavailable' };

/**
 * The configuration nginx actually serves, as `nginx -T` prints it.
 *
 * Every reader of the effective config — route rendering and installed
 * observation — takes it from here, on the bounded system path, so none of them
 * can wait on a stuck nginx or buffer an unbounded dump.
 */
export async function readNginxEffectiveConfig(
  executable = 'nginx',
): Promise<NginxEffectiveConfig> {
  const outcome = await runStageCommand({
    command: executable,
    args: ['-T'],
    cwd: '/',
    pathPolicy: 'bounded-system',
    timeoutMs: NGINX_DUMP_TIMEOUT_MS,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: NGINX_DUMP_MAX_OUTPUT_BYTES }, exit: 'judge' },
  });
  return outcome.exitCode === 0
    ? { status: 'ok', text: outcome.stdout }
    : { status: 'unavailable' };
}
