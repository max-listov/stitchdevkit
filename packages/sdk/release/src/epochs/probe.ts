import { access } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { overranCommandBound, presenceOf } from '../../../src/index.ts';
import { type CapturedCommand, runStageCommand } from '../engine/command.ts';
import { describeFailure } from '../terminal/failure-text.ts';

/**
 * A project's own measurements for an audit: a script that prints
 * `{"metrics":[{"name","value","unit"}]}` on stdout.
 *
 * Only numbers leave it. A name is a slug and a unit a short symbol, so nothing a user
 * typed can travel from the project's data into the audit through this door.
 */
const METRIC_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const METRIC_UNIT = /^[A-Za-z0-9/%_ -]{0,16}$/;
const MAX_METRICS = 200;

const EpochProbeOutputSchema = z.strictObject({
  metrics: z
    .array(
      z.strictObject({
        name: z.string().regex(METRIC_NAME),
        value: z.number(),
        unit: z.string().regex(METRIC_UNIT),
      }),
    )
    .max(MAX_METRICS),
});
type EpochProbeMetric = z.infer<typeof EpochProbeOutputSchema>['metrics'][number];

/** `absent` when the project declares no probe; `failed` names why a declared one gave nothing. */
export type EpochProbeOutcome =
  | { status: 'absent' }
  | { status: 'ok'; metrics: EpochProbeMetric[] }
  | { status: 'failed'; reason: string };

const PROBE_TIMEOUT_MS = 60_000;
const PROBE_OUTPUT_BYTES = 64 * 1024;

function failed(reason: string): EpochProbeOutcome {
  return { status: 'failed', reason };
}

/** The environment variables a probe reads its window from: the same bounds the logs are read over. */
const EPOCH_WINDOW_FROM_ENV = 'EPOCH_WINDOW_FROM';
const EPOCH_WINDOW_TO_ENV = 'EPOCH_WINDOW_TO';

/**
 * Runs the declared script with Bun under the bounded command runner; its stderr is never read
 * into the audit. With a `window`, the script gets its bounds as ISO-8601 instants in
 * `EPOCH_WINDOW_FROM` and `EPOCH_WINDOW_TO`, so its numbers cover the period the logs of the same
 * slice cover; a script that does not read them runs as before.
 */
export async function runEpochProbe(input: {
  script: string | undefined;
  projectRoot: string;
  timeoutMs?: number;
  window?: { from: string; to: string };
}): Promise<EpochProbeOutcome> {
  if (input.script === undefined) return { status: 'absent' };
  const script = path.resolve(input.projectRoot, input.script);
  const found = await presenceOf(() => access(script));
  if (found.status === 'absent') return failed(`probe-script-missing: ${input.script}`);
  if (found.status === 'unavailable')
    return failed(
      `probe-script-unreadable: ${input.script} (${found.cause instanceof Error ? found.cause.message : String(found.cause)})`,
    );
  let outcome: CapturedCommand;
  try {
    outcome = await runStageCommand({
      command: process.execPath,
      args: [script],
      cwd: input.projectRoot,
      ...(input.window
        ? {
            env: {
              [EPOCH_WINDOW_FROM_ENV]: input.window.from,
              [EPOCH_WINDOW_TO_ENV]: input.window.to,
            },
          }
        : {}),
      timeoutMs: input.timeoutMs ?? PROBE_TIMEOUT_MS,
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: PROBE_OUTPUT_BYTES }, exit: 'judge' },
    });
  } catch (cause) {
    if (overranCommandBound(cause, 'timeout')) return failed('probe-timeout');
    if (overranCommandBound(cause, 'output-budget'))
      return failed('probe-output-too-large');
    return failed(`probe-not-started: ${describeFailure(cause)}`);
  }
  if (outcome.exitCode !== 0) return failed(`probe-exit-${outcome.exitCode}`);
  let json: unknown;
  try {
    json = JSON.parse(outcome.stdout);
  } catch {
    return failed('probe-output-not-json');
  }
  const parsed = EpochProbeOutputSchema.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join('.') ?? '';
    return failed(`probe-output-invalid: ${where || 'root'}`);
  }
  return { status: 'ok', metrics: parsed.data.metrics };
}
