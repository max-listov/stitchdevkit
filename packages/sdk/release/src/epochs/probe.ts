import { access } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { overranCommandBound } from '../../../src/command-error.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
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

/** The environment variables a probe reads its window and bound target node facts from. */
export const EPOCH_WINDOW_FROM_ENV = 'EPOCH_WINDOW_FROM';
export const EPOCH_WINDOW_TO_ENV = 'EPOCH_WINDOW_TO';
export const EPOCH_SSH_HOST_ENV = 'EPOCH_SSH_HOST';
export const EPOCH_RUNTIME_ROOT_ENV = 'EPOCH_RUNTIME_ROOT';
export const EPOCH_ENVIRONMENT_FILE_ENV = 'EPOCH_ENVIRONMENT_FILE';

/** Bound target node facts forwarded to `epochs.probe` child scripts. */
export interface EpochProbeTarget {
  readonly sshHost?: string | undefined;
  readonly runtimeRoot?: string | undefined;
  readonly environmentFile?: string | undefined;
}

/** Typed view of the environment variables passed to an `epochs.probe` script. */
export interface EpochProbeContext {
  readonly sshHost?: string;
  readonly runtimeRoot?: string;
  readonly environmentFile?: string;
  readonly window?: { readonly from: string; readonly to: string };
}

/** Read bound target node facts and optional audit window bounds inside an `epochs.probe` script. */
export function readEpochProbeContext(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): EpochProbeContext {
  const nonEmpty = (name: string): string | undefined => {
    const raw = env[name]?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  };
  const sshHost = nonEmpty(EPOCH_SSH_HOST_ENV);
  const runtimeRoot = nonEmpty(EPOCH_RUNTIME_ROOT_ENV);
  const environmentFile = nonEmpty(EPOCH_ENVIRONMENT_FILE_ENV);
  const from = nonEmpty(EPOCH_WINDOW_FROM_ENV);
  const to = nonEmpty(EPOCH_WINDOW_TO_ENV);
  return {
    ...(sshHost !== undefined ? { sshHost } : {}),
    ...(runtimeRoot !== undefined ? { runtimeRoot } : {}),
    ...(environmentFile !== undefined ? { environmentFile } : {}),
    ...(from !== undefined && to !== undefined ? { window: { from, to } } : {}),
  };
}

/**
 * Runs the declared script with Bun under the bounded command runner; its stderr is never read
 * into the audit. With a `window`, the script gets its bounds as ISO-8601 instants in
 * `EPOCH_WINDOW_FROM` and `EPOCH_WINDOW_TO`; with a `target`, it also receives bound node facts in
 * `EPOCH_SSH_HOST`, `EPOCH_RUNTIME_ROOT` and `EPOCH_ENVIRONMENT_FILE`. A script that does not read
 * them runs as before.
 */
export async function runEpochProbe(input: {
  script: string | undefined;
  projectRoot: string;
  timeoutMs?: number;
  window?: { from: string; to: string };
  target?: EpochProbeTarget;
}): Promise<EpochProbeOutcome> {
  if (input.script === undefined) return { status: 'absent' };
  const script = path.resolve(input.projectRoot, input.script);
  const found = await presenceOf(() => access(script));
  if (found.status === 'absent') return failed(`probe-script-missing: ${input.script}`);
  if (found.status === 'unavailable')
    return failed(
      `probe-script-unreadable: ${input.script} (${found.cause instanceof Error ? found.cause.message : String(found.cause)})`,
    );
  const probeEnv: Record<string, string> = {};
  if (input.window) {
    probeEnv[EPOCH_WINDOW_FROM_ENV] = input.window.from;
    probeEnv[EPOCH_WINDOW_TO_ENV] = input.window.to;
  }
  if (input.target?.sshHost) probeEnv[EPOCH_SSH_HOST_ENV] = input.target.sshHost;
  if (input.target?.runtimeRoot)
    probeEnv[EPOCH_RUNTIME_ROOT_ENV] = input.target.runtimeRoot;
  if (input.target?.environmentFile)
    probeEnv[EPOCH_ENVIRONMENT_FILE_ENV] = input.target.environmentFile;
  let outcome: CapturedCommand;
  try {
    outcome = await runStageCommand({
      command: process.execPath,
      args: [script],
      cwd: input.projectRoot,
      ...(Object.keys(probeEnv).length > 0 ? { env: probeEnv } : {}),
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
