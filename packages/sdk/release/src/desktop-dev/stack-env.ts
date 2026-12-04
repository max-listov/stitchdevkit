import { BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from '../../../src/command.ts';

/** Default environment variable passing the owner's native log FIFO path to the bundle runner. */
export const DEFAULT_NATIVE_LOG_ENV_VAR = 'DEVKIT_DESKTOP_DEV_NATIVE_LOG';

/** Default Rust/native log level applied by the owner so caller shells do not silence dev logs. */
export const DEFAULT_DEV_APP_LOG_LEVEL = 'info';

export interface DesktopDevStackEnvOptions {
  readonly nativeLogPath: string;
  readonly nativeLogEnvVar?: string;
  readonly appLogLevel?: string;
  readonly extra?: Readonly<Record<string, string | undefined>>;
}

/**
 * Build the child environment for the managed desktop-dev stack: inherits `base` with Bun
 * inspector sockets stripped, injects the native log FIFO variable and `RUST_LOG`, and overlays
 * any explicit `extra` variables.
 */
export function buildDesktopDevStackEnv(
  base: Readonly<Record<string, string | undefined>>,
  options: DesktopDevStackEnvOptions,
): Record<string, string> {
  const nativeLogEnvVar = options.nativeLogEnvVar ?? DEFAULT_NATIVE_LOG_ENV_VAR;
  const appLogLevel = options.appLogLevel ?? DEFAULT_DEV_APP_LOG_LEVEL;
  const merged: Readonly<Record<string, string | undefined>> = {
    ...base,
    ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    ...(options.extra ?? {}),
    [nativeLogEnvVar]: options.nativeLogPath,
    RUST_LOG: appLogLevel,
  };
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}
