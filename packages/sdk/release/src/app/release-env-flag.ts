export const ENVIRONMENT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function isValidEnvironmentName(value: string): boolean {
  return ENVIRONMENT_NAME_RE.test(value);
}

interface ExtractedEnvironmentFlag {
  readonly environment: string | undefined;
  readonly args: string[];
  readonly error?: string;
}

/**
 * Extracts `-e <env>` or `-e=<env>` from CLI arguments for environment selection without touching
 * `--env` or `--profile` (which stay refused by `refuseReleaseProfileOptions`).
 */
export function extractEnvironmentFlag(
  args: readonly string[],
): ExtractedEnvironmentFlag {
  let environment: string | undefined;
  const remaining: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--') {
      remaining.push(...args.slice(index));
      break;
    }
    if (arg === '-e') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('-')) {
        return {
          environment: undefined,
          args: remaining,
          error: '-e requires an environment name (for example: -e production)',
        };
      }
      if (!ENVIRONMENT_NAME_RE.test(value)) {
        return {
          environment: undefined,
          args: remaining,
          error: `invalid environment name for -e: ${JSON.stringify(value)}`,
        };
      }
      if (environment !== undefined && environment !== value) {
        return {
          environment: undefined,
          args: remaining,
          error: `conflicting -e values: ${environment} and ${value}`,
        };
      }
      environment = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('-e=')) {
      const value = arg.slice(3);
      if (!ENVIRONMENT_NAME_RE.test(value)) {
        return {
          environment: undefined,
          args: remaining,
          error: `invalid environment name for -e: ${JSON.stringify(value)}`,
        };
      }
      if (environment !== undefined && environment !== value) {
        return {
          environment: undefined,
          args: remaining,
          error: `conflicting -e values: ${environment} and ${value}`,
        };
      }
      environment = value;
      continue;
    }
    remaining.push(arg);
  }
  return { environment, args: remaining };
}

/**
 * The environment named positionally by `bind [--json] <environment>`, skipping `--json` to
 * match `runBindCommand`.
 */
export function bindEnvironmentOf(args: readonly string[]): string | undefined {
  if (args[0] !== 'bind') return undefined;
  const positionals = args.slice(1).filter((token) => token !== '--json');
  const environment = positionals[0];
  return environment !== undefined && !environment.startsWith('-')
    ? environment
    : undefined;
}

/**
 * The environment a command targets: its `-e`, or the one `bind [--json] <environment>` names. A
 * short declaration is expanded for this environment, wherever the command runs it.
 */
export function targetEnvironmentOf(
  extracted: ExtractedEnvironmentFlag,
): string | undefined {
  if (extracted.environment !== undefined) return extracted.environment;
  return bindEnvironmentOf(extracted.args);
}
