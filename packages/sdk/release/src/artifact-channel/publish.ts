import { cp, lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEVKIT_ARCHIVE_DIRECTORY } from '../../../src/accountability/schemas.ts';
import {
  commandText,
  declaredEnvironment,
  requireExitZero,
  runFiniteCommand,
} from '../../../src/command.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  type ArtifactChannelAction,
  type ArtifactChannelPublication,
  defineReleaseArtifactChannel,
  parseArtifactChannelPublication,
  type ReleaseArtifactChannel,
} from './contract.ts';
import { readPublishedArtifact } from './manifest.ts';
import { artifactChannelAction } from './verdict.ts';

const DEFAULT_PUBLISH_TIMEOUT_MS = 20 * 60_000;
const CLONE_TIMEOUT_MS = 120_000;
const CHECKOUT_TIMEOUT_MS = 60_000;
const SOURCE_INSTALL_TIMEOUT_MS = 10 * 60_000;
const GIT_OUTPUT_MAX_BYTES = 1024 * 1024;
const COMMAND_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const REPORTED_TAIL_LINES = 3;

/** Minimal deployment context required to publish an artifact from repository source. */
export interface ArtifactPublishContext {
  readonly sha: string;
  readonly releaseRoot: string;
  readonly project: {
    readonly repositoryRoot: string;
    readonly commands: {
      readonly sourceInstall?: {
        readonly executable: string;
        readonly args: readonly string[];
        readonly cwd?: string;
      };
    };
  };
}

/** Options controlling isolated repository artifact publication. */
export interface PublishArtifactOptions {
  readonly report?: (line: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execPath?: string;
}

/** Options for publishing a deployed artifact channel if behind. */
export interface PublishDeployedArtifactOptions extends PublishArtifactOptions {
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

/**
 * Verify that `filePath` is an absolute path to a regular file (never a symlink) whose
 * POSIX permissions grant zero group or world access (`(mode & 0o077) === 0`).
 */
export async function assertOwnerOnlyFile(filePath: string): Promise<void> {
  if (!path.isAbsolute(filePath)) {
    throw new Error(`Secret file path must be absolute: ${filePath}`);
  }
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(filePath);
  } catch (cause) {
    throw new Error(`Secret file cannot be inspected: ${filePath}`, { cause });
  }
  if (info.isSymbolicLink()) {
    throw new Error(`Secret file must not be a symbolic link: ${filePath}`);
  }
  if (!info.isFile()) {
    throw new Error(`Secret path must be a regular file: ${filePath}`);
  }
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `Secret file ${filePath} has mode 0${mode.toString(8).padStart(3, '0')}; group and other permissions must be 0`,
    );
  }
}

/** Read and trim a non-empty secret value from an owner-only regular file. */
export async function readOwnerOnlySecret(filePath: string): Promise<string> {
  await assertOwnerOnlyFile(filePath);
  const value = (await readFile(filePath, 'utf8')).trim();
  if (value.length === 0) {
    throw new Error(`Secret file is empty: ${filePath}`);
  }
  return value;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  if (secrets.length === 0 || text.length === 0) return text;
  const ordered = [...new Set(secrets.filter((secret) => secret.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
  let output = text;
  for (const secret of ordered) {
    output = output.split(secret).join('[REDACTED]');
  }
  return output;
}

function redactError(error: unknown, secrets: readonly string[]): Error {
  if (secrets.length === 0) {
    return error instanceof Error ? error : new Error(String(error));
  }
  if (error instanceof Error) {
    const cleanMessage = redactSecrets(error.message, secrets);
    const cleanCause =
      error.cause !== undefined ? redactError(error.cause, secrets) : undefined;
    const sanitized = new Error(
      cleanMessage,
      cleanCause !== undefined ? { cause: cleanCause } : undefined,
    );
    sanitized.name = error.name;
    return sanitized;
  }
  return new Error(redactSecrets(String(error), secrets));
}

function assertNoSecretInArgv(argv: readonly string[], secrets: readonly string[]): void {
  for (const token of argv) {
    for (const secret of secrets) {
      if (secret.length > 0 && token.includes(secret)) {
        throw new Error(
          'Refusing to run artifact publication: secret value must not appear in command argv',
        );
      }
    }
  }
}

/**
 * Clone `context.project.repositoryRoot` at `context.sha` into managed run scratch,
 * run `sourceInstall` without secrets, and execute `publication.command` with declared
 * environment and owner-only secrets. Scratch is always removed on exit or failure.
 */
export async function publishArtifactFromRepository(
  context: ArtifactPublishContext,
  publication: ArtifactChannelPublication,
  options?: PublishArtifactOptions,
): Promise<void> {
  const validatedPublication = parseArtifactChannelPublication(publication);
  const sha = GitShaSchema.parse(context.sha.trim());
  const sourceInstall = context.project.commands.sourceInstall;
  if (!sourceInstall) {
    throw new Error(
      'Project commands.sourceInstall is required for artifact publication from repository source',
    );
  }

  const ambientEnv = options?.env ?? Bun.env;
  const home = ambientEnv.HOME?.trim();
  if (!home) {
    throw new Error('HOME environment variable is required for artifact publication');
  }
  const existingPath = ambientEnv.PATH?.trim();
  if (!existingPath) {
    throw new Error('PATH environment variable is required for artifact publication');
  }
  const execDir = path.dirname(options?.execPath ?? process.execPath);
  const baseEnv: Record<string, string> = {
    PATH: `${execDir}:${existingPath}`,
    HOME: home,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };

  // Pre-flight all secrets before creating scratch or spawning any subprocess.
  const resolvedSecrets: Record<string, string> = {};
  const secretValuesToRedact: string[] = [];
  for (const [envName, spec] of Object.entries(validatedPublication.secrets ?? {})) {
    if (spec.as === 'value') {
      const secretValue = await readOwnerOnlySecret(spec.file);
      resolvedSecrets[envName] = secretValue;
      secretValuesToRedact.push(secretValue);
    } else {
      await assertOwnerOnlyFile(spec.file);
      resolvedSecrets[envName] = spec.file;
    }
  }

  await withRunScratch(
    { prefix: 'stitchdevkit-artifact-publication' },
    async (scratch) => {
      const source = path.join(scratch.root, 'source');

      const cloneOutcome = await runFiniteCommand({
        argv: [
          'git',
          'clone',
          '--quiet',
          '--no-checkout',
          '--',
          context.project.repositoryRoot,
          source,
        ],
        environment: declaredEnvironment(baseEnv),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: GIT_OUTPUT_MAX_BYTES } },
        timeoutMs: CLONE_TIMEOUT_MS,
      });
      requireExitZero(cloneOutcome, 'git clone --no-checkout');

      const checkoutOutcome = await runFiniteCommand({
        argv: ['git', 'checkout', '--quiet', '--detach', sha],
        cwd: source,
        environment: declaredEnvironment(baseEnv),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: GIT_OUTPUT_MAX_BYTES } },
        timeoutMs: CHECKOUT_TIMEOUT_MS,
      });
      requireExitZero(checkoutOutcome, `git checkout --detach ${sha}`);

      const releaseArchives = path.join(context.releaseRoot, DEVKIT_ARCHIVE_DIRECTORY);
      if ((await lstatOrNull(releaseArchives)) !== null) {
        const targetArchives = path.join(source, DEVKIT_ARCHIVE_DIRECTORY);
        await mkdir(path.dirname(targetArchives), { recursive: true });
        await cp(releaseArchives, targetArchives, { recursive: true });
      }

      const installOutcome = await runFiniteCommand({
        argv: [sourceInstall.executable, ...sourceInstall.args],
        cwd: path.join(source, sourceInstall.cwd ?? '.'),
        environment: declaredEnvironment(baseEnv),
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: COMMAND_OUTPUT_MAX_BYTES } },
        timeoutMs: SOURCE_INSTALL_TIMEOUT_MS,
      });
      requireExitZero(installOutcome, `sourceInstall (${sourceInstall.executable})`);

      const argv =
        typeof validatedPublication.command === 'function'
          ? validatedPublication.command({
              sha,
              baseUrl: validatedPublication.baseUrl,
              distributionDir: validatedPublication.distributionDir,
              sourceRoot: source,
            })
          : validatedPublication.command;

      if (argv.length === 0 || !argv[0]) {
        throw new Error('Artifact publication command must name an executable');
      }
      assertNoSecretInArgv(argv, secretValuesToRedact);

      const publishCwd = path.resolve(source, validatedPublication.cwd ?? '.');
      const relCwd = path.relative(source, publishCwd);
      if (relCwd.startsWith('..') || path.isAbsolute(relCwd)) {
        throw new Error(
          `Artifact publication cwd escapes source root: ${validatedPublication.cwd}`,
        );
      }

      const publishEnv = declaredEnvironment({
        ...baseEnv,
        ...(validatedPublication.env ?? {}),
        ...resolvedSecrets,
      });

      try {
        const publishOutcome = await runFiniteCommand({
          argv,
          cwd: publishCwd,
          environment: publishEnv,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: COMMAND_OUTPUT_MAX_BYTES } },
          timeoutMs: validatedPublication.timeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS,
        });
        requireExitZero(publishOutcome, `artifact publication (${argv[0]})`);

        if (options?.report) {
          const tail = commandText(publishOutcome, 'stdout', {
            trim: true,
            invalid: 'replace',
          })
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
            .slice(-REPORTED_TAIL_LINES);
          for (const line of tail) {
            options.report(redactSecrets(line, secretValuesToRedact));
          }
        }
      } catch (error) {
        throw redactError(error, secretValuesToRedact);
      }
    },
  );
}

/**
 * Check whether the deployed commit needs to be published to `channel`, publish from
 * repository source when required, and re-read the manifest to confirm the version moved.
 */
export async function publishDeployedArtifact(
  context: ArtifactPublishContext,
  channel: ReleaseArtifactChannel,
  options?: PublishDeployedArtifactOptions,
): Promise<ArtifactChannelAction> {
  const validated = defineReleaseArtifactChannel(channel);
  if (!validated.publication) {
    throw new Error(`${validated.label}: publication is not configured`);
  }
  const sha = GitShaSchema.parse(context.sha.trim());

  const deployedVersion = await validated.versionAt(sha, context.project.repositoryRoot);
  const readOptions = {
    expectedName: validated.artifactName,
    label: validated.label,
    requireSignature: validated.requireSignature ?? true,
    ...(validated.trust !== undefined ? { trust: validated.trust } : {}),
    ...(validated.unpublishedState !== undefined
      ? { unpublishedState: validated.unpublishedState }
      : {}),
    ...(options?.fetch ? { fetch: options.fetch } : {}),
  };

  const published = await readPublishedArtifact(validated.manifestUrl, readOptions);
  const action = artifactChannelAction({
    sha,
    deployedVersion,
    published,
    label: validated.label,
  });

  if (action.kind === 'refuse') {
    throw new Error(action.reason);
  }
  if (action.kind === 'current') {
    options?.report?.(action.reason);
    return action;
  }

  options?.report?.(action.reason);
  await publishArtifactFromRepository(
    { ...context, sha },
    validated.publication,
    options,
  );

  const after = await readPublishedArtifact(validated.manifestUrl, readOptions);
  if (after === null || after.version !== deployedVersion) {
    throw new Error(
      `${validated.label}: channel reports ${after === null ? 'empty' : after.version} after publishing ${deployedVersion}`,
    );
  }
  if (after.commit !== sha) {
    throw new Error(
      `${validated.label}: channel reports commit ${after.commit} for ${after.version} after publishing ${sha}`,
    );
  }

  return action;
}
