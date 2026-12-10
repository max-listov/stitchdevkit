export interface CliEnvironmentContext {
  readonly agent: boolean;
  readonly agentSignal: string | null;
  readonly ci: boolean;
  readonly interactive: boolean;
  readonly color: boolean;
}

export interface CliEnvironmentInput {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdinTty?: boolean;
  readonly stdoutTty?: boolean;
  readonly term?: string;
  /** `null` says the terminal has no `NO_COLOR`, whatever the environment holds. */
  readonly noColor?: string | null;
}

const DIRECT_AGENT_VARIABLES: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'AI_AGENT',
  'DEVKIT_NON_INTERACTIVE',
];

const AGENT_PREFIXES: readonly string[] = ['CODEX_', 'ANTIGRAVITY_'];

function isTruthyVariable(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== '0' && normalized !== 'false';
}

/**
 * Identify whether the current environment belongs to a coding agent, CI runner,
 * or non-interactive terminal.
 *
 * Agent and CI environments always disable ANSI color escapes and interactive prompts
 * so machine readers receive plain, deterministic output without hanging on input.
 */
export function detectAgentSignal(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): string | null {
  for (const name of DIRECT_AGENT_VARIABLES) {
    if (isTruthyVariable(env[name])) return name;
  }
  for (const key of Object.keys(env).sort()) {
    if (
      AGENT_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
      isTruthyVariable(env[key])
    ) {
      return key;
    }
  }
  return null;
}

/** Return true when an agent or non-interactive automation variable is active. */
export function isAgentEnvironment(
  env: Readonly<Record<string, string | undefined>> = Bun.env,
): boolean {
  return detectAgentSignal(env) !== null || isTruthyVariable(env.CI);
}

/** Evaluate full CLI presentation capabilities from environment and TTY state. */
export function detectCliEnvironment(
  input: CliEnvironmentInput = {},
): CliEnvironmentContext {
  const env = input.env ?? Bun.env;
  const agentSignal = detectAgentSignal(env);
  const agent = agentSignal !== null;
  const ci = isTruthyVariable(env.CI);
  const stdinTty = input.stdinTty ?? Boolean(process.stdin.isTTY);
  const stdoutTty = input.stdoutTty ?? Boolean(process.stdout.isTTY);
  const term = input.term ?? env.TERM;
  const noColor =
    input.noColor === undefined ? env.NO_COLOR : (input.noColor ?? undefined);
  const interactive =
    stdinTty && stdoutTty && term !== 'dumb' && noColor === undefined && !agent && !ci;
  return {
    agent,
    agentSignal,
    ci,
    interactive,
    color: interactive,
  };
}
