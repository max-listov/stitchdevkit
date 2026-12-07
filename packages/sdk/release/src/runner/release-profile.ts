import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';

const MAX_RELEASE_PROFILE_BYTES = 262_144;
const PROFILE_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

const ReleaseProfileSlugSchema = z
  .string()
  .regex(
    PROFILE_SLUG_PATTERN,
    'must start with a lowercase letter or digit and use only [a-z0-9._-]',
  )
  .refine((value) => !value.includes('..'), 'must not contain ".."');

const SystemAccountNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);

export const ReleaseDeployProfileSchema = z.strictObject({
  schema: z.literal('release-deploy-profile/v1').optional(),
  sshHost: z.string().min(1),
  runtimeRoot: AbsolutePathSchema,
  repositoryRoot: AbsolutePathSchema.optional(),
  environmentFile: AbsolutePathSchema.optional(),
  branch: z.string().min(1).optional(),
  user: SystemAccountNameSchema.optional(),
  group: SystemAccountNameSchema.optional(),
  launcher: AbsolutePathSchema.optional(),
  domain: z.string().min(1).optional(),
  ports: z
    .record(z.string().regex(/^[a-zA-Z0-9_-]+$/), z.number().int().min(1).max(65_535))
    .optional(),
  env: ReleaseProfileSlugSchema.optional(),
});
export type ReleaseDeployProfile = z.infer<typeof ReleaseDeployProfileSchema>;

export interface ReleaseProfileContext {
  readonly profilePath?: string | undefined;
  readonly envName?: string | undefined;
}

export type ReleaseProfileErrorCode =
  | 'release-profile-invalid-slug'
  | 'release-profile-args-invalid'
  | 'release-profile-missing'
  | 'release-profile-unreadable'
  | 'release-profile-invalid-json'
  | 'release-profile-invalid-schema';

/** Fail-closed error raised during release deploy profile resolution or validation. */
export class ReleaseProfileError extends Error {
  constructor(
    readonly code: ReleaseProfileErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'ReleaseProfileError';
  }
}

export interface ResolveReleaseProfileOptions {
  id: string;
  profilePath?: string | undefined;
  envName?: string | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  etcRoot?: string | undefined;
  homeDir?: string | null | undefined;
  cwd?: string | undefined;
}

export interface LoadReleaseProfileOptionsBase extends ResolveReleaseProfileOptions {}

export type LoadReleaseProfileOptions<T = ReleaseDeployProfile> =
  LoadReleaseProfileOptionsBase & {
    schema?: z.ZodType<T> | undefined;
  };

const profileContextStorage = new AsyncLocalStorage<ReleaseProfileContext>();
const profileContextStack: ReleaseProfileContext[] = [];
let manualProfileContext: ReleaseProfileContext | null = null;

/** Explicitly set or clear the active release profile context for the current runner turn. */
export function setActiveReleaseProfileContext(
  context: ReleaseProfileContext | null,
): void {
  manualProfileContext = context ? { ...context } : null;
}

/** Read the active release profile context established by `devkit-release` or a test scope. */
export function getActiveReleaseProfileContext(): ReleaseProfileContext | null {
  const fromStorage = profileContextStorage.getStore();
  if (fromStorage !== undefined) return fromStorage;
  const fromStack = profileContextStack[profileContextStack.length - 1];
  if (fromStack !== undefined) return fromStack;
  return manualProfileContext;
}

/** Execute an operation with an explicit release profile context, always restoring on exit. */
export async function withReleaseProfileContext<T>(
  context: ReleaseProfileContext,
  action: () => Promise<T> | T,
): Promise<T> {
  const frozen: ReleaseProfileContext = {
    ...(context.profilePath !== undefined ? { profilePath: context.profilePath } : {}),
    ...(context.envName !== undefined ? { envName: context.envName } : {}),
  };
  profileContextStack.push(frozen);
  try {
    return await profileContextStorage.run(frozen, () => action());
  } finally {
    const index = profileContextStack.lastIndexOf(frozen);
    if (index >= 0) profileContextStack.splice(index, 1);
  }
}

function assertSlug(value: string, label: string): string {
  const parsed = ReleaseProfileSlugSchema.safeParse(value);
  if (!parsed.success) {
    throw new ReleaseProfileError(
      'release-profile-invalid-slug',
      `invalid release profile ${label} "${value}": ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}

/** Environment variable holding an explicit deploy profile path for `<id>`. */
export function releaseProfileEnvVarName(id: string): string {
  const slug = assertSlug(id, 'id');
  return `${slug.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}_RELEASE_PROFILE`;
}

/**
 * Parse and remove `--profile <path>` and `--env <name>` from `devkit-release` CLI arguments
 * before importing the project's release declaration or dispatching downstream commands.
 */
export function extractReleaseProfileArgs(args: readonly string[]): {
  profilePath?: string;
  envName?: string;
  remainingArgs: string[];
} {
  let profilePath: string | undefined;
  let envName: string | undefined;
  const remainingArgs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (current === undefined) continue;
    if (current === '--') {
      remainingArgs.push(...args.slice(index));
      break;
    }
    if (current === '--profile' || current.startsWith('--profile=')) {
      if (profilePath !== undefined) {
        throw new ReleaseProfileError(
          'release-profile-args-invalid',
          '--profile may be specified at most once',
        );
      }
      let value: string | undefined;
      if (current === '--profile') {
        index += 1;
        value = args[index];
      } else {
        value = current.slice('--profile='.length);
      }
      if (value === undefined || value.trim() === '') {
        throw new ReleaseProfileError(
          'release-profile-args-invalid',
          '--profile requires a non-empty file path',
        );
      }
      profilePath = value;
      continue;
    }
    if (current === '--env' || current.startsWith('--env=')) {
      if (envName !== undefined) {
        throw new ReleaseProfileError(
          'release-profile-args-invalid',
          '--env may be specified at most once',
        );
      }
      let value: string | undefined;
      if (current === '--env') {
        index += 1;
        value = args[index];
      } else {
        value = current.slice('--env='.length);
      }
      if (value === undefined || value.trim() === '') {
        throw new ReleaseProfileError(
          'release-profile-args-invalid',
          '--env requires a non-empty environment name',
        );
      }
      envName = assertSlug(value, 'environment name');
      continue;
    }
    remainingArgs.push(current);
  }
  return {
    ...(profilePath !== undefined ? { profilePath } : {}),
    ...(envName !== undefined ? { envName } : {}),
    remainingArgs,
  };
}

function safeOsHomeDir(): string | null {
  try {
    const home = os.homedir();
    return home.trim() === '' ? null : home;
  } catch {
    // tolerates: environments without HOME or a passwd home entry; user config fallback is skipped cleanly.
    return null;
  }
}

function resolveHomeDir(options: ResolveReleaseProfileOptions): string | null {
  if (options.homeDir !== undefined) {
    return options.homeDir && options.homeDir.trim() !== '' ? options.homeDir : null;
  }
  if (options.env !== undefined) {
    const fromEnv = options.env.HOME;
    return fromEnv && fromEnv.trim() !== '' ? fromEnv : null;
  }
  const fromProcess = Bun.env.HOME;
  return fromProcess && fromProcess.trim() !== '' ? fromProcess : safeOsHomeDir();
}

function resolveCandidatePaths(options: ResolveReleaseProfileOptions): {
  id: string;
  envName: string;
  envVarName: string;
  candidates: string[];
} {
  const id = assertSlug(options.id, 'id');
  const env = options.env ?? Bun.env;
  const activeContext = getActiveReleaseProfileContext();
  const rawEnvName =
    options.envName ??
    activeContext?.envName ??
    (env.DEVKIT_RELEASE_ENV && env.DEVKIT_RELEASE_ENV.trim() !== ''
      ? env.DEVKIT_RELEASE_ENV.trim()
      : 'prod');
  const envName = assertSlug(rawEnvName, 'environment name');
  const envVarName = releaseProfileEnvVarName(id);
  const cwd = options.cwd ?? process.cwd();

  const explicitProfile = options.profilePath ?? activeContext?.profilePath;
  if (explicitProfile !== undefined) {
    if (explicitProfile.trim() === '') {
      throw new ReleaseProfileError(
        'release-profile-args-invalid',
        'explicit profilePath must be non-empty',
      );
    }
    return {
      id,
      envName,
      envVarName,
      candidates: [path.resolve(cwd, explicitProfile)],
    };
  }

  const fromEnvVar = env[envVarName];
  if (fromEnvVar !== undefined && fromEnvVar.trim() !== '') {
    return {
      id,
      envName,
      envVarName,
      candidates: [path.resolve(cwd, fromEnvVar.trim())],
    };
  }

  const etcRoot = options.etcRoot ?? '/etc';
  const candidates = [path.join(etcRoot, id, 'releases', `${envName}.json`)];
  const homeDir = resolveHomeDir(options);
  if (homeDir !== null) {
    candidates.push(path.join(homeDir, '.config', id, 'releases', `${envName}.json`));
  }
  return { id, envName, envVarName, candidates };
}

function missingProfileError(resolved: {
  id: string;
  envName: string;
  envVarName: string;
  candidates: string[];
}): ReleaseProfileError {
  const checkedList = resolved.candidates
    .map((candidate, index) => `  ${index + 1}. ${candidate}`)
    .join('\n');
  return new ReleaseProfileError(
    'release-profile-missing',
    `release deploy profile for "${resolved.id}" (env "${resolved.envName}") was not found; checked in priority order:\n${checkedList}\nPass --profile <path>, set ${resolved.envVarName}, or provision one of the canonical paths above.`,
  );
}

/**
 * Resolve the canonical deploy profile path for `<id>` in priority order:
 * 1) explicit `profilePath` / `devkit-release --profile <path>`
 * 2) `<UPPER_SNAKE_ID>_RELEASE_PROFILE` environment variable
 * 3) `/etc/<id>/releases/<envName>.json`
 * 4) `~/.config/<id>/releases/<envName>.json` (skipped when home directory is absent)
 */
export async function resolveReleaseProfilePath(
  options: ResolveReleaseProfileOptions,
): Promise<string> {
  const resolved = resolveCandidatePaths(options);
  for (const candidate of resolved.candidates) {
    let metadata: Awaited<ReturnType<typeof lstatOrNull>>;
    try {
      metadata = await lstatOrNull(candidate);
    } catch (cause) {
      throw new ReleaseProfileError(
        'release-profile-unreadable',
        `cannot inspect release deploy profile at ${candidate}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    if (metadata === null) continue;
    if (metadata.isSymbolicLink()) {
      throw new ReleaseProfileError(
        'release-profile-unreadable',
        `release deploy profile must be a regular file, not a symbolic link: ${candidate}`,
      );
    }
    if (!metadata.isFile()) {
      throw new ReleaseProfileError(
        'release-profile-unreadable',
        `release deploy profile must be a regular file: ${candidate}`,
      );
    }
    return candidate;
  }
  throw missingProfileError(resolved);
}

async function readFirstProfileCandidate(
  options: ResolveReleaseProfileOptions,
): Promise<{ filePath: string; text: string }> {
  const resolved = resolveCandidatePaths(options);
  for (const candidate of resolved.candidates) {
    try {
      const text = await readBoundedRegularFile(candidate, MAX_RELEASE_PROFILE_BYTES);
      return { filePath: candidate, text };
    } catch (cause) {
      if (isMissing(cause)) continue;
      throw new ReleaseProfileError(
        'release-profile-unreadable',
        `cannot read release deploy profile at ${candidate}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }
  throw missingProfileError(resolved);
}

/**
 * Resolve, read (bounded regular file, refusing symlinks/directories), parse and validate
 * the release deploy profile for `<id>`.
 */
export async function loadReleaseProfile(
  options: LoadReleaseProfileOptionsBase & { schema?: undefined },
): Promise<ReleaseDeployProfile>;
export async function loadReleaseProfile<T>(
  options: LoadReleaseProfileOptionsBase & { schema: z.ZodType<T> },
): Promise<T>;
export async function loadReleaseProfile<T>(
  options: LoadReleaseProfileOptions<T>,
): Promise<ReleaseDeployProfile | T> {
  const { filePath, text } = await readFirstProfileCandidate(options);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (cause) {
    throw new ReleaseProfileError(
      'release-profile-invalid-json',
      `release deploy profile at ${filePath} contains invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const validator = options.schema ?? ReleaseDeployProfileSchema;
  const validated = validator.safeParse(parsedJson);
  if (!validated.success) {
    const details = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ReleaseProfileError(
      'release-profile-invalid-schema',
      `release deploy profile at ${filePath} failed schema validation: ${details}`,
      { cause: validated.error },
    );
  }
  return validated.data;
}
