import { CodedError } from '../../../src/coded-error.ts';

/**
 * Typed error codes emitted by the desktop-dev supervisor primitive.
 * Callers branch on `error.code`, never on human-readable message prose.
 */
export type DesktopDevErrorCode =
  | 'DEV_STACK_CONFIG_INVALID'
  | 'DEV_RESTART_WORK_ACTIVE'
  | 'DEV_GROUP_RECORD_INVALID'
  | 'DEV_OWNER_ALREADY_RUNNING'
  | 'DEV_GROUP_OWNERSHIP_UNPROVEN'
  | 'DEV_GROUP_DRAIN_TIMEOUT'
  | 'DEV_LOG_FIFO_FAILED'
  | 'DEV_LOG_FIFO_NO_READER'
  | 'DEV_VITE_COMMAND_EMPTY'
  | 'DEV_BUNDLE_FOREIGN_COPY'
  | 'DEV_BUNDLE_MISSING'
  | 'DEV_BUNDLE_START_TIMEOUT'
  | 'DEV_MANAGER_COMMAND_FAILED'
  | 'DEV_STOP_APP_STILL_RUNNING'
  | 'DEV_NOT_READY';

export class DesktopDevError extends CodedError<DesktopDevErrorCode> {
  readonly activeWork?: readonly string[];

  constructor(
    code: DesktopDevErrorCode,
    message: string,
    options?: ErrorOptions & { readonly activeWork?: readonly string[] },
  ) {
    super(code, message, options);
    if (options?.activeWork !== undefined) this.activeWork = options.activeWork;
  }
}

/** Type guard for `DesktopDevError`, optionally narrowing to a specific error code. */
export function isDesktopDevError(
  error: unknown,
  code?: DesktopDevErrorCode,
): error is DesktopDevError {
  if (!(error instanceof DesktopDevError)) return false;
  return code === undefined ? true : error.code === code;
}
