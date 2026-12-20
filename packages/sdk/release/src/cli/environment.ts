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

/**
 * Explicit runtime markers exported by active coding-agent sessions or
 * non-interactive overrides.
 *
 * Static user, editor, or daemon configuration variables sharing a vendor
 * prefix (for example `CODEX_APP_SERVER_USE_LOCAL_DAEMON`, `CODEX_HOME`, or
 * `ANTIGRAVITY_APP_DATA_DIR`) are deliberately excluded so interactive human
 * terminals retain full TUI and ANSI color capabilities.
 */
const AGENT_SESSION_VARIABLES: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'AI_AGENT',
  'DEVKIT_NON_INTERACTIVE',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_CI',
  'CODEX_NON_INTERACTIVE',
  'CODEX_TOOL_CALL_ID',
  'CODEX_MANAGED_BY_NPM',
  'CODEX_MANAGED_BY_BUN',
  'CODEX_MANAGED_BY_PNPM',
  'CODEX_MANAGED_BY_VITE_PLUS',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'AGY_CONVERSATION_ID',
  'OPENCODE',
  'OPENCODE_SESSION_ID',
];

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
  for (const name of AGENT_SESSION_VARIABLES) {
    if (isTruthyVariable(env[name])) return name;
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
