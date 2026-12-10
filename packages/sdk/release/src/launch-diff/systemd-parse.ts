import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';
import {
  nullableInteger,
  systemdDurationUsec,
} from '../host-apps/systemd-observation.ts';
import {
  type LaunchDefinition,
  LaunchDefinitionSchema,
  type LaunchLogs,
} from './contract.ts';
import {
  isEngineReleaseEnvVar,
  type LaunchPathContext,
  normalizeArgv,
  normalizeLogPath,
  normalizeReleaseRelativePath,
  sortEnvironmentRecord,
} from './normalize-paths.ts';
import {
  parseUnitFileDirectives,
  tokenizeSystemdWords,
  unescapeSystemdBytes,
} from './systemd-unit-text.ts';

const FILE_LOG_PREFIXES: readonly string[] = ['append:', 'file:', 'truncate:'];
const JOURNAL_LOG_MODES = new Set(['journal', 'journal+console', 'kmsg', 'kmsg+console']);
const BINDING_ENV_FILE_PATTERN = /\/runtime\/systemd\/[^/]+\.environment$/u;

export type ParsedSystemdLaunch =
  | { readonly status: 'found'; readonly definition: LaunchDefinition }
  | { readonly status: 'absent' }
  | { readonly status: 'unknown'; readonly reason: string };

/** Fallback parser for `systemctl show --property=ExecStart` brace syntax when unit text is absent. */
function parseShowExecStart(raw: string | undefined): string[] | null {
  if (!raw) return null;
  const argvMatch = /argv\[\]=([^;]+?)(?:\s*;|\s*\})/u.exec(raw);
  if (argvMatch?.[1]) {
    const tokens = tokenizeSystemdWords(argvMatch[1].trim(), { unescapeDollar: false });
    if (tokens.length > 0) return tokens;
  }
  const pathMatch = /path=([^ ;}]+)/u.exec(raw);
  return pathMatch?.[1] ? [pathMatch[1]] : null;
}

function parseShowEnvironment(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim() === '') return {};
  const result: Record<string, string> = {};
  for (const token of tokenizeSystemdWords(raw, { unescapeDollar: false })) {
    const separator = token.indexOf('=');
    if (separator < 1) continue;
    result[token.slice(0, separator)] = token.slice(separator + 1);
  }
  return result;
}

function parseShowEnvironmentFiles(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const paths: string[] = [];
  for (const entry of values) {
    for (const match of entry.matchAll(/(?:^|\s)(-?\/[^\s;]+)/gu)) {
      const raw = match[1]?.replace(/^-/u, '');
      if (raw) paths.push(raw);
    }
  }
  return paths;
}

type StreamTarget =
  | { readonly kind: 'journal' }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'unknown' };

function classifyStream(raw: string | null, context: LaunchPathContext): StreamTarget {
  if (!raw || raw === 'inherit') return { kind: 'journal' };
  for (const prefix of FILE_LOG_PREFIXES) {
    if (raw.startsWith(prefix)) {
      const target = unescapeSystemdBytes(raw.slice(prefix.length).trim());
      if (target.startsWith('/')) {
        return { kind: 'file', path: normalizeLogPath(target, context) };
      }
      return { kind: 'unknown' };
    }
  }
  if (JOURNAL_LOG_MODES.has(raw)) return { kind: 'journal' };
  return { kind: 'unknown' };
}

function parseSystemdLogs(input: {
  standardOutput: string | null;
  standardError: string | null;
  logNamespace: string | null;
  context: LaunchPathContext;
}): LaunchLogs {
  const stdoutStream = classifyStream(input.standardOutput, input.context);
  const stderrStream =
    input.standardError === null || input.standardError === 'inherit'
      ? stdoutStream
      : classifyStream(input.standardError, input.context);

  if (stdoutStream.kind === 'journal' && stderrStream.kind === 'journal') {
    return {
      mode: 'journal',
      out: null,
      error: null,
      combined: null,
      namespace: input.logNamespace,
    };
  }
  if (stdoutStream.kind === 'file' && stderrStream.kind === 'file') {
    const combined = stdoutStream.path === stderrStream.path ? stdoutStream.path : null;
    return {
      mode: 'file',
      out: stdoutStream.path,
      error: stderrStream.path,
      combined,
      namespace: null,
    };
  }
  if (
    (stdoutStream.kind === 'file' && stderrStream.kind === 'journal') ||
    (stdoutStream.kind === 'journal' && stderrStream.kind === 'file')
  ) {
    return {
      mode: 'mixed',
      out: stdoutStream.kind === 'file' ? stdoutStream.path : null,
      error: stderrStream.kind === 'file' ? stderrStream.path : null,
      combined: null,
      namespace: input.logNamespace,
    };
  }
  return {
    mode: 'unknown',
    out: stdoutStream.kind === 'file' ? stdoutStream.path : null,
    error: stderrStream.kind === 'file' ? stderrStream.path : null,
    combined: null,
    namespace: input.logNamespace,
  };
}

function usecToMs(raw: string | undefined): number | null {
  const usec = systemdDurationUsec(raw);
  return usec === null ? null : Math.round(usec / 1_000);
}

/**
 * Parse a live systemd unit from read-only `systemctl show` output and optional `systemctl cat`
 * unit file text. Never reads any file referenced by `EnvironmentFile=`.
 */
export function parseSystemdLaunchDefinition(input: {
  readonly processName: string;
  readonly unit: string;
  readonly showStdout: string;
  readonly unitText?: string | null | undefined;
  readonly pathContext?: LaunchPathContext | undefined;
}): ParsedSystemdLaunch {
  const properties = parseProperties(input.showStdout);
  const loadState = scalarProperty(properties, 'LoadState');
  if (!loadState) {
    return {
      status: 'unknown',
      reason: `systemd unit ${input.unit} reported no LoadState`,
    };
  }
  if (loadState === 'not-found') {
    if (!input.unitText || input.unitText.trim() === '') return { status: 'absent' };
  }
  if (loadState !== 'loaded' && loadState !== 'not-found') {
    return {
      status: 'unknown',
      reason: `systemd unit ${input.unit} is not readable (LoadState=${loadState})`,
    };
  }

  const parsedUnit = input.unitText ? parseUnitFileDirectives(input.unitText) : null;
  const pathContext = input.pathContext ?? {};
  const rawArgv =
    parsedUnit?.execStartArgv ?? parseShowExecStart(properties.get('ExecStart')?.at(-1));
  const normalizedArgv = rawArgv ? normalizeArgv(rawArgv, pathContext) : null;
  if (!normalizedArgv) {
    return {
      status: 'unknown',
      reason: `systemd unit ${input.unit} has no readable ExecStart`,
    };
  }

  const rawWorkingDir =
    parsedUnit?.workingDirectory ?? scalarProperty(properties, 'WorkingDirectory') ?? '';
  const cwd =
    rawWorkingDir === '' ? '/' : normalizeReleaseRelativePath(rawWorkingDir, pathContext);

  const stopTimeoutMs = usecToMs(scalarProperty(properties, 'TimeoutStopUSec'));
  const maxMemoryBytes = nullableInteger(scalarProperty(properties, 'MemoryMax'));

  const restartRaw = scalarProperty(properties, 'Restart');
  const restart = restartRaw && restartRaw !== '' ? restartRaw : null;
  const isNoRestart = restart === 'no';
  const restartDelayMs = isNoRestart
    ? null
    : usecToMs(scalarProperty(properties, 'RestartUSec'));
  const restartSteps = isNoRestart
    ? null
    : nullableInteger(scalarProperty(properties, 'RestartSteps'));
  const restartMaxDelayMs = isNoRestart
    ? null
    : usecToMs(scalarProperty(properties, 'RestartMaxDelayUSec'));

  const startLimitIntervalMs =
    parsedUnit !== null && !parsedUnit.hasExplicitStartLimitInterval
      ? null
      : usecToMs(scalarProperty(properties, 'StartLimitIntervalUSec'));
  const startLimitBurst =
    parsedUnit !== null && !parsedUnit.hasExplicitStartLimitBurst
      ? null
      : nullableInteger(scalarProperty(properties, 'StartLimitBurst'));

  const standardOutput =
    parsedUnit?.standardOutput ?? scalarProperty(properties, 'StandardOutput') ?? null;
  const standardError =
    parsedUnit?.standardError ?? scalarProperty(properties, 'StandardError') ?? null;
  const logNamespaceRaw =
    parsedUnit?.logNamespace ?? scalarProperty(properties, 'LogNamespace') ?? null;
  const logNamespace = logNamespaceRaw && logNamespaceRaw !== '' ? logNamespaceRaw : null;

  const logs = parseSystemdLogs({
    standardOutput,
    standardError,
    logNamespace,
    context: pathContext,
  });

  const rawEnv =
    parsedUnit !== null
      ? parsedUnit.environment
      : parseShowEnvironment(scalarProperty(properties, 'Environment'));
  const staticEnvironment = sortEnvironmentRecord(
    Object.fromEntries(
      Object.entries(rawEnv).filter(([name]) => !isEngineReleaseEnvVar(name)),
    ),
  );

  const envFiles =
    parsedUnit !== null
      ? parsedUnit.environmentFiles
      : parseShowEnvironmentFiles(properties.get('EnvironmentFiles'));
  const projectEnvFile =
    envFiles.find((candidate) => !BINDING_ENV_FILE_PATTERN.test(candidate)) ?? null;

  return {
    status: 'found',
    definition: LaunchDefinitionSchema.parse({
      processName: input.processName,
      unit: input.unit,
      source: 'systemd',
      executable: normalizedArgv.executable,
      args: normalizedArgv.args,
      cwd,
      stopTimeoutMs,
      maxMemoryBytes,
      restartPolicy: {
        restart,
        restartDelayMs,
        restartSteps,
        restartMaxDelayMs,
        startLimitIntervalMs,
        startLimitBurst,
      },
      logs,
      staticEnvironment,
      environmentFile: projectEnvFile,
    }),
  };
}
