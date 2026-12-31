import path from 'node:path';
import { LaunchdPlistConfigSchema } from 'stitchkit/service-host';
import { z } from 'zod';
import { applicationBundleOf } from '../contract/macos-application.ts';
import { ProjectIdSchema } from '../contract/observation.ts';
import {
  isReservedInfrastructureName,
  isReservedStandbyName,
} from '../contract/reserved-names.ts';
import {
  type DevStandBootPolicy,
  DevStandBootPolicySchema,
  LoopbackReadinessUrlSchema,
} from '../dev-stand/platform-schemas.ts';
import { isForbiddenShellExecutable } from '../dev-stand/shell-executable.ts';

/** Default memory limit (MiB) when neither CLI nor the setting `app-budget` gives one. */
export const DEFAULT_QUICK_RUN_MEMORY_MB = 512;

/** Default CPU quota (%) when neither CLI nor the setting `app-budget` gives one. */
export const DEFAULT_QUICK_RUN_CPU_PERCENT = 100;

/** Minimum graceful stop timeout (ms) accepted for a quick-run service. */
export const MIN_QUICK_RUN_STOP_TIMEOUT_MS = 1_000;

/** Maximum graceful stop timeout (ms) accepted for a quick-run service (10 minutes). */
export const MAX_QUICK_RUN_STOP_TIMEOUT_MS = 600_000;

/** Default stop timeout (ms) before systemd or launchd force-kills a quick-run unit. */
export const DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS = 15_000;

/** Validate a graceful stop timeout (ms) for quick-run services or throw `quick-run-args-invalid`. */
export function assertQuickRunStopTimeoutMs(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_QUICK_RUN_STOP_TIMEOUT_MS ||
    value > MAX_QUICK_RUN_STOP_TIMEOUT_MS
  ) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--stop-timeout-ms must be an integer between ${MIN_QUICK_RUN_STOP_TIMEOUT_MS} and ${MAX_QUICK_RUN_STOP_TIMEOUT_MS}: ${value}`,
    );
  }
  return value;
}

/** Default restart delay (seconds) before systemd brings a failed quick-run process back. */
export const DEFAULT_QUICK_RUN_RESTART_SEC = 2;

const QUICK_RUN_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BARE_EXECUTABLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

const BUN_SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const GENERIC_SCRIPT_STEMS: ReadonlySet<string> = new Set([
  'index',
  'main',
  'app',
  'server',
  'start',
  'run',
  'cli',
]);

const GENERIC_DIR_NAMES: ReadonlySet<string> = new Set([
  'tmp',
  'var',
  'run',
  'srv',
  'opt',
  'home',
  'root',
  'usr',
  'etc',
  'src',
  'dist',
  'bin',
]);

/** Default readiness probe timeout (ms) when `--readiness` is supplied. */
export const DEFAULT_QUICK_RUN_READINESS_TIMEOUT_MS = 30_000;

/** Schema of typed refusal codes produced by declaration-free quick-run operations. */
export const QuickRunRefusalCodeSchema = z.enum([
  'quick-run-args-invalid',
  'quick-run-name-invalid',
  'quick-run-command-invalid',
  'quick-run-cwd-invalid',
  'quick-run-env-invalid',
  'quick-run-env-file-unsafe',
  'quick-run-executable-unsafe',
  'quick-run-linux-required',
  'quick-run-root-required',
  'quick-run-root-user-refused',
  'quick-run-identity-invalid',
  'quick-run-ownership-refused',
  'quick-run-unit-shadows-host-unit',
  'quick-run-not-found',
  'quick-run-policy-refused',
  'quick-run-readiness-failed',
  'quick-run-command-failed',
  'quick-run-export-refused',
]);

/** Typed refusal codes produced by declaration-free quick-run operations. */
export type QuickRunRefusalCode = z.infer<typeof QuickRunRefusalCodeSchema>;

/** Structured failure thrown when a quick-run operation refuses fail-closed. */
export class QuickRunRefusal extends Error {
  constructor(
    readonly code: QuickRunRefusalCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'QuickRunRefusal';
  }
}

/** Restart policy accepted for quick-run systemd services. */
export const QuickRunRestartPolicySchema = z.enum(['on-failure', 'always', 'no']);
export type QuickRunRestartPolicy = z.infer<typeof QuickRunRestartPolicySchema>;

/** macOS `launchd` `ProcessType` values accepted by quick-run (`--process-type`). */
export const QuickRunProcessTypeSchema =
  LaunchdPlistConfigSchema.shape.processType.unwrap();
export type QuickRunProcessType = z.infer<typeof QuickRunProcessTypeSchema>;

/** Default deployment environment for ad-hoc processes when `--environment` is omitted. */
export const DEFAULT_QUICK_RUN_ENVIRONMENT = 'local';

/** Explicit project ID accepted by `devkit process` (`--project`) for grouping processes whose cwd sits outside a repository. */
export const QuickRunProjectSchema = ProjectIdSchema.max(64);

/** Deployment environment accepted by `devkit process` (`--environment`); forbids reserved `'quick-run'`. */
export const QuickRunEnvironmentSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine((value) => value !== 'quick-run', {
    error:
      'environment "quick-run" is reserved; use local, development, stage, or production',
  });

/** Validate a `devkit process --environment` value or throw `quick-run-args-invalid`. */
export function assertQuickRunEnvironment(raw: string): string {
  const parsed = QuickRunEnvironmentSchema.safeParse(raw);
  if (!parsed.success) {
    const detail =
      raw === 'quick-run'
        ? '--environment "quick-run" is reserved; use local, development, stage, or production'
        : `--environment must be a lowercase slug matching /^[a-z0-9][a-z0-9-]{0,63}$/: ${raw}`;
    throw new QuickRunRefusal('quick-run-args-invalid', detail);
  }
  return parsed.data;
}

/** Validate a quick-run `--project` value or throw `quick-run-args-invalid`. */
export function assertQuickRunProject(raw: string): string {
  const parsed = QuickRunProjectSchema.safeParse(raw);
  if (!parsed.success) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--project must be a lowercase project id matching /^[a-z0-9-]+$/ (at most 64 characters): ${raw}`,
    );
  }
  return parsed.data;
}

/** Validate a macOS `launchd` `ProcessType` value or throw `quick-run-args-invalid`. */
export function assertQuickRunProcessType(raw: string): QuickRunProcessType {
  const parsed = QuickRunProcessTypeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--process-type must be Background, Standard, Adaptive, or Interactive: ${raw}`,
    );
  }
  return parsed.data;
}

/** Validate a `devkit process` boot policy (`auto` | `manual`) or throw `quick-run-args-invalid`. */
export function assertQuickRunBootPolicy(raw: string): DevStandBootPolicy {
  const parsed = DevStandBootPolicySchema.safeParse(raw);
  if (!parsed.success) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--boot must be auto or manual: ${raw}`,
    );
  }
  return parsed.data;
}

/** Validate a `--readiness` loopback HTTP URL or throw `quick-run-args-invalid`. */
export function assertQuickRunReadinessUrl(raw: string): string {
  const parsed = LoopbackReadinessUrlSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--readiness must be a loopback HTTP URL (127.0.0.1, localhost, or [::1]) without credentials: ${detail}`,
    );
  }
  return parsed.data;
}

/** Validate an environment variable name for `--unset-env` or throw `quick-run-env-invalid`. */
export function assertQuickRunEnvKey(raw: string): string {
  if (!ENV_KEY_PATTERN.test(raw)) {
    throw new QuickRunRefusal(
      'quick-run-env-invalid',
      `environment variable name must match /^[A-Za-z_][A-Za-z0-9_]*$/: ${raw}`,
    );
  }
  return raw;
}

/** Map a validated quick-run process name to its systemd `.service` unit filename. */
export function quickRunUnitName(name: string): string {
  return `${name}.service`;
}

/** Validate a quick-run process name against syntax, reserved infrastructure, and standby namespaces. */
export const QuickRunNameSchema = z.string().superRefine((value, ctx) => {
  if (!QUICK_RUN_NAME_PATTERN.test(value) || value.includes('..')) {
    ctx.addIssue({
      code: 'custom',
      message:
        'process name must be a lowercase slug matching /^[a-z0-9][a-z0-9._-]{0,63}$/ without ".."',
    });
    return;
  }
  const unit = quickRunUnitName(value);
  if (isReservedInfrastructureName(value) || isReservedInfrastructureName(unit)) {
    ctx.addIssue({
      code: 'custom',
      message: `process name "${value}" uses a reserved infrastructure prefix`,
    });
    return;
  }
  if (isReservedStandbyName(unit)) {
    ctx.addIssue({
      code: 'custom',
      message: `process name "${value}" collides with the reserved standby unit suffix`,
    });
  }
});

/** Assert and return a validated quick-run process name or throw `quick-run-name-invalid`. */
export function assertQuickRunName(raw: string): string {
  const parsed = QuickRunNameSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new QuickRunRefusal('quick-run-name-invalid', detail, { cause: parsed.error });
  }
  return parsed.data;
}

/** Whether a string contains control bytes or a trailing backslash unsafe for systemd units. */
function hasUnsafeUnitControlChars(value: string): boolean {
  return /[\0\r\n]/.test(value) || value.endsWith('\\');
}

/** Parse one `KEY=VALUE` environment assignment into a validated pair. */
export function parseQuickRunEnvAssignment(raw: string): [string, string] {
  const eqIndex = raw.indexOf('=');
  if (eqIndex < 1) {
    throw new QuickRunRefusal(
      'quick-run-env-invalid',
      `--env entry must use KEY=VALUE syntax: ${raw}`,
    );
  }
  const key = raw.slice(0, eqIndex);
  const value = raw.slice(eqIndex + 1);
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new QuickRunRefusal(
      'quick-run-env-invalid',
      `environment variable name must match /^[A-Za-z_][A-Za-z0-9_]*$/: ${key}`,
    );
  }
  if (hasUnsafeUnitControlChars(value)) {
    throw new QuickRunRefusal(
      'quick-run-env-invalid',
      `environment value for "${key}" must be single-line without NUL bytes or trailing backslash`,
    );
  }
  return [key, value];
}

/** Normalized executable and argument vector for a quick-run invocation. */
export interface NormalizedQuickRunCommand {
  /** Declared executable (`bun`, bare binary name, `./...`, or absolute path). */
  executable: string;
  /** Arguments passed verbatim to the executable. */
  args: readonly string[];
  /** True when a bare JS/TS script path was expanded to `bun <script>`. */
  inferredBunScript: boolean;
  /** Local script file path to verify on disk when running a script under `bun`, or `null`. */
  scriptTarget: string | null;
}

function hasBunScriptExtension(token: string): boolean {
  const ext = path.posix.extname(token).toLowerCase();
  return BUN_SCRIPT_EXTENSIONS.has(ext);
}

function validateDeclaredExecutableToken(value: string): void {
  if (value.length === 0 || value.length > 512) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      'command executable must be between 1 and 512 characters',
    );
  }
  if (hasUnsafeUnitControlChars(value) || value.includes('\\')) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `command executable contains unsafe characters: ${value}`,
    );
  }
  if (
    /\s/.test(value) &&
    (process.platform !== 'darwin' || applicationBundleOf(value) === null)
  ) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `command executable must not contain whitespace: ${value}`,
    );
  }
  if (isForbiddenShellExecutable(value)) {
    throw new QuickRunRefusal(
      'quick-run-executable-unsafe',
      `shell launcher "${path.posix.basename(value)}" is not permitted; invoke the runtime or script directly`,
    );
  }
  if (!value.includes('/')) {
    if (!BARE_EXECUTABLE_PATTERN.test(value)) {
      throw new QuickRunRefusal(
        'quick-run-command-invalid',
        `bare executable name must contain only [A-Za-z0-9._+-]: ${value}`,
      );
    }
    return;
  }
  if (!value.startsWith('/') && !value.startsWith('./')) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `path executable must be absolute or start with "./": ${value}`,
    );
  }
}

function findBunScriptArgument(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--') {
      const next = args[index + 1];
      return next !== undefined &&
        (hasBunScriptExtension(next) || next.startsWith('./') || next.startsWith('/'))
        ? next
        : null;
    }
    if (token.startsWith('-')) continue;
    if (token === 'run' || token === 'x') return null;
    if (hasBunScriptExtension(token) || token.startsWith('./') || token.startsWith('/')) {
      return token;
    }
    return null;
  }
  return null;
}

/**
 * Normalize a CLI command vector (`./bot.ts`, `bun ./bot.ts --poll`, or `/usr/bin/my-app --serve`)
 * into a direct executable, argument vector, and optional local script path for preflight checks.
 */
export function normalizeQuickRunCommand(
  rawCommand: readonly string[],
): NormalizedQuickRunCommand {
  if (rawCommand.length === 0) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      'missing command or script to run',
    );
  }
  const [first, ...rest] = rawCommand;
  if (first === undefined || first.length === 0) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      'command executable must not be empty',
    );
  }
  for (const token of rawCommand) {
    if (hasUnsafeUnitControlChars(token)) {
      throw new QuickRunRefusal(
        'quick-run-command-invalid',
        `command argument contains unsafe control characters or trailing backslash: ${token}`,
      );
    }
  }

  if (hasBunScriptExtension(first)) {
    return {
      executable: 'bun',
      args: [first, ...rest],
      inferredBunScript: true,
      scriptTarget: first,
    };
  }

  validateDeclaredExecutableToken(first);
  const scriptTarget =
    path.posix.basename(first).toLowerCase() === 'bun'
      ? findBunScriptArgument(rest)
      : null;
  return {
    executable: first,
    args: [...rest],
    inferredBunScript: false,
    scriptTarget,
  };
}

function slugifyPart(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-');
}

function stemOfToken(token: string): string {
  const base = path.posix.basename(token);
  const ext = path.posix.extname(base);
  const withoutExt =
    ext.length > 0 && base.length > ext.length ? base.slice(0, -ext.length) : base;
  return slugifyPart(withoutExt);
}

/**
 * Derive a deterministic, lowercase systemd-safe name from the working directory and target
 * script or executable when `--name` is omitted.
 */
export function deriveQuickRunName(input: {
  cwd: string;
  command: NormalizedQuickRunCommand;
}): string {
  const dirSlug = slugifyPart(path.posix.basename(input.cwd));
  const targetToken = input.command.scriptTarget ?? input.command.executable;
  const targetSlug = stemOfToken(targetToken);
  const usableDir = dirSlug.length > 0 && !GENERIC_DIR_NAMES.has(dirSlug) ? dirSlug : '';
  const usableTarget =
    targetSlug.length > 0 && !GENERIC_SCRIPT_STEMS.has(targetSlug) ? targetSlug : '';

  let candidate: string;
  if (usableDir && usableTarget) {
    candidate =
      usableDir === usableTarget || usableDir.endsWith(`-${usableTarget}`)
        ? usableDir
        : `${usableDir}-${usableTarget}`;
  } else if (usableTarget) {
    candidate = usableTarget;
  } else if (usableDir) {
    candidate = usableDir;
  } else {
    candidate = slugifyPart(path.posix.basename(input.command.executable)) || 'app';
  }

  const bounded = candidate.slice(0, 64).replace(/[^a-z0-9]+$/g, '');
  return assertQuickRunName(bounded);
}
