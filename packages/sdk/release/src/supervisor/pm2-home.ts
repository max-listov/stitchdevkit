import { userInfo } from 'node:os';
import path from 'node:path';

/** An explicit supervisor home wins; a service without HOME uses its native account. */
export function pm2Home(
  environment: Record<string, string | undefined> = Bun.env,
  accountHome: () => string = () => userInfo().homedir,
): string {
  if (environment.PM2_HOME !== undefined) return environment.PM2_HOME;
  return path.join(environment.HOME || accountHome(), '.pm2');
}

/** The names a `pm2` command the engine runs carries, and so the only ones PM2 merges from it. */
export const PM2_CLI_ENVIRONMENT_NAMES = ['PM2_HOME', 'PATH', 'HOME'];

/**
 * What a `pm2` command runs with, and nothing else. PM2 merges the CLI's environment into every
 * app it starts or reloads, under the app's own `env`, so an operator's shell would otherwise
 * reach the process: a variable its generation never declared, another process's declaration,
 * whatever Bun loaded from a `.env` in the caller's directory. The app's environment is the
 * ecosystem `env` of its generation; the CLI carries only what PM2 itself needs to find its
 * daemon and the interpreters.
 */
export function pm2CliEnvironment(
  environment: Record<string, string | undefined> = Bun.env,
): Record<string, string> {
  const cli: Record<string, string> = { PM2_HOME: pm2Home(environment) };
  for (const name of PM2_CLI_ENVIRONMENT_NAMES.filter((one) => one !== 'PM2_HOME')) {
    const value = environment[name];
    if (value !== undefined) cli[name] = value;
  }
  return cli;
}
