import { z } from 'zod';
import { type LaunchDefinition, LaunchDefinitionSchema } from './contract.ts';
import {
  isEngineReleaseEnvVar,
  type LaunchPathContext,
  normalizeLogPath,
  normalizeReleaseArgument,
  normalizeReleaseRelativePath,
  sortEnvironmentRecord,
} from './normalize-paths.ts';

const LegacyArgListSchema = z.union([z.string(), z.array(z.string())]);
const LegacyMemoryValueSchema = z.union([z.number().nonnegative(), z.string().min(1)]);
const LegacyDurationValueSchema = z.union([z.number().nonnegative(), z.string().min(1)]);
const LegacyEnvValueSchema = z.union([z.string(), z.number(), z.boolean()]);

/**
 * Neutral schema for a single process entry in a legacy process-manager JSON snapshot.
 * Extra runtime metadata keys carried by external dumps are tolerated while consumed fields
 * are strictly validated.
 */
const LegacyProcessLaunchInputSchema = z
  .object({
    name: z.string().min(1),
    exec_interpreter: z.string().min(1).optional(),
    interpreter: z.string().min(1).optional(),
    interpreter_args: LegacyArgListSchema.optional(),
    node_args: LegacyArgListSchema.optional(),
    script: z.string().min(1),
    args: LegacyArgListSchema.optional(),
    cwd: z.string().min(1).optional(),
    kill_timeout: z.number().int().nonnegative().optional(),
    max_memory_restart: LegacyMemoryValueSchema.optional(),
    min_uptime: LegacyDurationValueSchema.optional(),
    max_restarts: z.number().int().nonnegative().optional(),
    restart_delay: z.number().int().nonnegative().optional(),
    exp_backoff_restart_delay: z.number().int().nonnegative().optional(),
    autorestart: z.boolean().optional(),
    out_file: z.string().min(1).optional(),
    error_file: z.string().min(1).optional(),
    log_file: z.string().min(1).optional(),
    env: z.record(z.string().min(1), LegacyEnvValueSchema).optional(),
    env_file: z.string().min(1).optional(),
  })
  .loose();

const LegacyProcessDumpSchema = z.union([
  z.array(LegacyProcessLaunchInputSchema),
  z.object({ apps: z.array(LegacyProcessLaunchInputSchema) }).loose(),
  z.object({ processes: z.array(LegacyProcessLaunchInputSchema) }).loose(),
]);

function splitLegacyArgs(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value !== 'string') return [...value];
  const trimmed = value.trim();
  return trimmed === '' ? [] : trimmed.split(/\s+/u);
}

/** Parse a legacy memory limit (`1073741824`, `"1G"`, `"512M"`, `"256K"`, `"1024B"`) to bytes. */
export function parseLegacyMemoryBytes(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid legacy max_memory_restart byte count: ${String(value)}`);
    }
    return value;
  }
  const trimmed = value.trim();
  const match = /^(\d+)(?:([KMGTP])B?|B)?$/iu.exec(trimmed);
  if (!match?.[1]) {
    throw new Error(`Invalid legacy max_memory_restart value: ${value}`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? '').toUpperCase();
  const multipliers: Record<string, number> = {
    '': 1,
    K: 1_024,
    M: 1_024 ** 2,
    G: 1_024 ** 3,
    T: 1_024 ** 4,
    P: 1_024 ** 5,
  };
  const multiplier = multipliers[unit];
  if (multiplier === undefined) {
    throw new Error(`Unsupported legacy max_memory_restart unit: ${value}`);
  }
  const bytes = amount * multiplier;
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`Legacy max_memory_restart exceeds safe integer bytes: ${value}`);
  }
  return bytes;
}

/** Parse a legacy duration (`60000`, `"60s"`, `"1m"`, `"500ms"`) to milliseconds. */
export function parseLegacyDurationMs(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid legacy duration value: ${String(value)}`);
    }
    return value;
  }
  const trimmed = value.trim();
  const match = /^(\d+)(ms|s|m|h)?$/iu.exec(trimmed);
  if (!match?.[1]) {
    throw new Error(`Invalid legacy duration string: ${value}`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? 'ms').toLowerCase();
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
  };
  const multiplier = multipliers[unit];
  if (multiplier === undefined) {
    throw new Error(`Unsupported legacy duration unit: ${value}`);
  }
  const milliseconds = amount * multiplier;
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new Error(`Legacy duration exceeds safe integer milliseconds: ${value}`);
  }
  return milliseconds;
}

/**
 * Normalize one legacy process-manager JSON record into the canonical `LaunchDefinition` shape
 * so it can be compared semantically against a systemd release declaration.
 */
export function normalizeLegacyProcessLaunch(
  raw: unknown,
  pathContext: LaunchPathContext = {},
): LaunchDefinition {
  const entry = LegacyProcessLaunchInputSchema.parse(raw);
  const rawInterpreter = entry.exec_interpreter ?? entry.interpreter;
  const interpreter =
    rawInterpreter !== undefined && rawInterpreter !== 'none' ? rawInterpreter : null;
  const interpreterArgs = splitLegacyArgs(entry.interpreter_args ?? entry.node_args);
  const scriptPath = normalizeReleaseRelativePath(entry.script, pathContext);
  const scriptArgs = splitLegacyArgs(entry.args).map((arg) =>
    normalizeReleaseArgument(arg, pathContext),
  );

  const executable = interpreter ?? scriptPath;
  const args =
    interpreter !== null
      ? [...interpreterArgs, scriptPath, ...scriptArgs]
      : [...scriptArgs];

  const cwd =
    entry.cwd !== undefined ? normalizeReleaseRelativePath(entry.cwd, pathContext) : '.';
  const stopTimeoutMs = entry.kill_timeout ?? null;
  const maxMemoryBytes =
    entry.max_memory_restart !== undefined
      ? parseLegacyMemoryBytes(entry.max_memory_restart)
      : null;

  const restart = entry.autorestart === false ? 'no' : 'always';
  const restartDelayMs =
    restart === 'no'
      ? null
      : (entry.restart_delay ?? entry.exp_backoff_restart_delay ?? null);
  const startLimitIntervalMs =
    entry.min_uptime !== undefined ? parseLegacyDurationMs(entry.min_uptime) : null;
  const startLimitBurst = entry.max_restarts ?? null;

  const outLog = entry.out_file ? normalizeLogPath(entry.out_file, pathContext) : null;
  const errorLog = entry.error_file
    ? normalizeLogPath(entry.error_file, pathContext)
    : null;
  const combinedLog = entry.log_file
    ? normalizeLogPath(entry.log_file, pathContext)
    : outLog !== null && outLog === errorLog
      ? outLog
      : null;
  const hasAnyFileLog = outLog !== null || errorLog !== null || combinedLog !== null;

  const staticEnvironment = sortEnvironmentRecord(
    Object.fromEntries(
      Object.entries(entry.env ?? {})
        .filter(([name]) => !isEngineReleaseEnvVar(name))
        .map(([name, value]) => [name, String(value)]),
    ),
  );

  return LaunchDefinitionSchema.parse({
    processName: entry.name,
    unit: null,
    source: 'legacy-dump',
    executable,
    args,
    cwd,
    stopTimeoutMs,
    maxMemoryBytes,
    restartPolicy: {
      restart,
      restartDelayMs,
      restartSteps: null,
      restartMaxDelayMs: null,
      startLimitIntervalMs,
      startLimitBurst,
    },
    logs: {
      mode: hasAnyFileLog ? 'file' : 'unknown',
      out: outLog ?? combinedLog,
      error: errorLog ?? combinedLog,
      combined: combinedLog,
      namespace: null,
    },
    staticEnvironment,
    environmentFile: entry.env_file ?? null,
  });
}

/** Parse a full legacy dump JSON payload (array or `{ apps }` / `{ processes }` wrapper). */
export function parseLegacyProcessDump(
  raw: unknown,
  pathContext: LaunchPathContext = {},
): LaunchDefinition[] {
  const parsed = LegacyProcessDumpSchema.parse(raw);
  const items: readonly unknown[] = Array.isArray(parsed)
    ? parsed
    : 'apps' in parsed && Array.isArray(parsed.apps)
      ? parsed.apps
      : 'processes' in parsed && Array.isArray(parsed.processes)
        ? parsed.processes
        : [];
  const definitions = items.map((item) =>
    normalizeLegacyProcessLaunch(item, pathContext),
  );
  const seen = new Set<string>();
  for (const definition of definitions) {
    if (seen.has(definition.processName)) {
      throw new Error(
        `Duplicate process name in legacy launch dump: ${definition.processName}`,
      );
    }
    seen.add(definition.processName);
  }
  return definitions.sort((left, right) =>
    left.processName.localeCompare(right.processName),
  );
}
