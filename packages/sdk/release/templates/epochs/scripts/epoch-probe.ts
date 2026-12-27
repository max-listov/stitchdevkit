#!/usr/bin/env bun
/**
 * The epoch's domain probe: the project's numbers that are not in the logs.
 *
 * `epoch context` runs this script under Bun from the project root and reads its stdout as
 * `{"metrics":[{"name","value","unit"}]}`. The probe only reads and only counts:
 *  - a metric name is a slug `^[a-z][a-z0-9_.-]{0,63}$`, a unit a short symbol (up to 16 characters);
 *  - a value is a finite number; at most 200 metrics, at most 64 KiB of output, at most 60 s;
 *  - stderr does not reach the audit, and an exit code other than 0 is "probe unavailable", not zero;
 *  - no names, addresses, user messages or any other personal data.
 *
 * The slice window comes in the environment: `EPOCH_WINDOW_FROM` and `EPOCH_WINDOW_TO`, ISO-8601,
 * the same bounds `epoch context` reads the logs over. Count aggregates over `[from, to)` so the
 * numbers and the logs of one slice describe one period. Without them (a run by hand) there is no
 * window, and the probe reports only what does not depend on one.
 *
 * This example is harmless: it reports one metric and reads nothing. Adapt it to the project in
 * `collectMetrics` and declare it in the release declaration: `epochs: { probe: 'scripts/epoch-probe.ts' }`.
 */

export {};

interface Metric {
  name: string;
  value: number;
  unit: string;
}

/** The bounds of the slice window, when `epoch context` passed them. */
function epochWindow(): { from: Date; to: Date } | null {
  const from = Bun.env.EPOCH_WINDOW_FROM;
  const to = Bun.env.EPOCH_WINDOW_TO;
  if (!from || !to) return null;
  return { from: new Date(from), to: new Date(to) };
}

async function collectMetrics(): Promise<Metric[]> {
  // PROJECT: the queries over the project's data go here: aggregates over the slice window, such as
  // the number of messages, payments, delivery failures — `WHERE created_at >= $from AND created_at < $to`.
  // Only COUNT/SUM/ratios, only reads; connection strings come from the project's environment, not
  // from this file. An aggregate that cannot be counted is an exception (the probe becomes
  // "unavailable"), not `0`: zero is a measured value.
  const metrics: Metric[] = [{ name: 'probe.example', value: 1, unit: 'count' }];
  const window = epochWindow();
  // An example aggregate over the given window: its length. Replace it with a number from the project's data.
  if (window)
    metrics.push({
      name: 'probe.window',
      value: (window.to.getTime() - window.from.getTime()) / 3_600_000,
      unit: 'h',
    });
  return metrics;
}

console.log(JSON.stringify({ metrics: await collectMetrics() }));
