import path from 'node:path';
import { env as processEnvironment } from 'node:process';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { formatNpmCommandOutput } from '../foreign-text/npm.ts';
import { runNpmFiniteCommand } from './command-runner.ts';
import {
  type NpmPublicationDependencies,
  NpmPublicationError,
  type PublishTrustedNpmResult,
  PublishTrustedNpmResultSchema,
  type TrustedNpmPackageSubject,
  type TrustedNpmSource,
} from './contracts.ts';
import {
  assertUniqueSubjects,
  readSealedPackageArchive,
  resolveTrustedNpmSource,
} from './package-archive.ts';
import { inspectResolvedRegistryPackage } from './registry.ts';
import { waitForNpmVisibility } from './visibility.ts';

const NPM_PUBLISH_TIMEOUT_MS = 180_000;
const PRECHECK_HTTP_TIMEOUT_MS = 45_000;

/**
 * Verify that the current process executes inside GitHub Actions with OIDC minting enabled
 * on the exact declared repository, workflow path and git ref before invoking `npm publish`.
 */
export function assertGithubOidcPublishContext(input: {
  readonly source: TrustedNpmSource;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): void {
  const resolved = resolveTrustedNpmSource(input.source);
  const env = input.env ?? processEnvironment;
  if (env.GITHUB_ACTIONS !== 'true') {
    throw new NpmPublicationError(
      'oidc-context-invalid',
      'trusted npm publication requires GITHUB_ACTIONS=true',
    );
  }
  const tokenUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  if (!tokenUrl || tokenUrl.trim().length === 0) {
    throw new NpmPublicationError(
      'oidc-context-invalid',
      'trusted npm publication requires ACTIONS_ID_TOKEN_REQUEST_URL (id-token: write permission)',
    );
  }
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestToken || requestToken.trim().length === 0) {
    throw new NpmPublicationError(
      'oidc-context-invalid',
      'trusted npm publication requires ACTIONS_ID_TOKEN_REQUEST_TOKEN (id-token: write permission)',
    );
  }
  if (
    (env.NODE_AUTH_TOKEN ?? '').trim().length > 0 ||
    (env.NPM_TOKEN ?? '').trim().length > 0
  ) {
    throw new NpmPublicationError(
      'oidc-context-invalid',
      'trusted npm publication refuses ambient NODE_AUTH_TOKEN or NPM_TOKEN credentials',
    );
  }
  const actualRef = env.GITHUB_REF;
  if (actualRef !== resolved.workflowRef) {
    throw new NpmPublicationError(
      'oidc-context-invalid',
      `GITHUB_REF is ${actualRef ?? '<unset>'}, expected ${resolved.workflowRef}`,
    );
  }
  const expectedWorkflowRef = `${resolved.repository}/${resolved.workflowPath}@${resolved.workflowRef}`;
  const actualWorkflowRef = env.GITHUB_WORKFLOW_REF;
  if (actualWorkflowRef !== expectedWorkflowRef) {
    throw new NpmPublicationError(
      'oidc-context-invalid',
      `GITHUB_WORKFLOW_REF is ${actualWorkflowRef ?? '<unset>'}, expected ${expectedWorkflowRef}`,
    );
  }
}

/**
 * Publish one or more sealed `.tgz` packages through npm Trusted Publishing (`--provenance`):
 *   1. Inspect ALL subjects against npm BEFORE publishing any sibling (refusing `metadata-only`
 *      or `tarball-mismatch` before creating any new version).
 *   2. Idempotently skip already byte-identical (`verified`) versions.
 *   3. Verify GitHub Actions OIDC context when any package needs publishing, re-check archive
 *      SHA-256 immediately before `npm publish`, and handle crash-after-write idempotency.
 *   4. Run `waitForNpmVisibility` in parallel across ALL subjects in the release set.
 */
export async function publishTrustedNpmPackages(input: {
  readonly packages: readonly TrustedNpmPackageSubject[];
  readonly source: TrustedNpmSource;
  readonly visibilityTimeoutMs?: number;
  readonly visibilityPollIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly dependencies?: NpmPublicationDependencies;
}): Promise<PublishTrustedNpmResult> {
  if (input.packages.length === 0) {
    throw new NpmPublicationError(
      'invalid-configuration',
      'publishTrustedNpmPackages requires at least one package subject',
    );
  }
  assertUniqueSubjects(input.packages);
  const resolvedSource = resolveTrustedNpmSource(input.source);
  const fetchImpl = input.dependencies?.fetch ?? ((url, init) => fetch(url, init));
  const runCommand = input.dependencies?.runCommand ?? runNpmFiniteCommand;
  const env = input.dependencies?.env ?? processEnvironment;

  const archives = await Promise.all(
    input.packages.map((pkg) => readSealedPackageArchive(pkg)),
  );

  const precheckTimeout = AbortSignal.timeout(PRECHECK_HTTP_TIMEOUT_MS);
  const precheckSignal = input.signal
    ? AbortSignal.any([input.signal, precheckTimeout])
    : precheckTimeout;

  const inspections = await Promise.all(
    archives.map((archive) =>
      inspectResolvedRegistryPackage({
        archive,
        registryUrl: resolvedSource.registryUrl,
        fetchImpl,
        signal: precheckSignal,
      }),
    ),
  );

  for (const inspection of inspections) {
    if (inspection.status === 'metadata-only') {
      throw new NpmPublicationError('registry-metadata-only', inspection.detail);
    }
    if (inspection.status === 'tarball-mismatch') {
      throw new NpmPublicationError('registry-tarball-mismatch', inspection.detail);
    }
  }

  const missingIndices = inspections
    .map((inspection, index) => (inspection.status === 'missing' ? index : -1))
    .filter((index) => index >= 0);

  if (missingIndices.length > 0) {
    assertGithubOidcPublishContext({ source: input.source, env });
  }

  const published: string[] = [];
  const reused: string[] = [];

  for (let index = 0; index < archives.length; index += 1) {
    const archive = archives[index];
    const inspection = inspections[index];
    if (!archive || !inspection) continue;
    const id = `${archive.subject.name}@${archive.subject.version}`;
    if (inspection.status === 'verified') {
      reused.push(id);
      continue;
    }

    input.signal?.throwIfAborted();
    const currentSha256 = await fileSha256(archive.subject.archivePath, {
      expectedBytes: archive.bytes,
      ...(input.signal ? { signal: input.signal } : {}),
    }).catch((cause: unknown) => {
      throw new NpmPublicationError(
        'archive-changed',
        `sealed archive changed before npm publish for ${id}: ${archive.subject.archivePath}`,
        { cause },
      );
    });
    if (currentSha256 !== archive.sha256) {
      throw new NpmPublicationError(
        'archive-changed',
        `sealed archive SHA-256 changed before npm publish for ${id}`,
      );
    }

    const argv: [string, ...string[]] = [
      'npm',
      'publish',
      archive.subject.archivePath,
      '--access',
      'public',
      '--registry',
      resolvedSource.registryUrl.origin,
      '--ignore-scripts',
      '--provenance',
    ];
    let commandResult: { exitCode: number; stdout: string; stderr: string } | null = null;
    let commandError: unknown = null;
    try {
      commandResult = await runCommand({
        argv,
        cwd: path.dirname(archive.subject.archivePath),
        timeoutMs: NPM_PUBLISH_TIMEOUT_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (input.signal?.aborted) {
        throw new NpmPublicationError('aborted', `npm publish aborted for ${id}`, {
          cause: error,
        });
      }
      commandError = error;
    }

    if (
      commandError !== null ||
      (commandResult !== null && commandResult.exitCode !== 0)
    ) {
      const failureCause =
        commandError ??
        new Error(
          `npm publish exited ${commandResult?.exitCode ?? 'unknown'}: ${formatNpmCommandOutput(commandResult?.stdout ?? '', commandResult?.stderr ?? '')}`,
        );
      const recoverySignal = input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(PRECHECK_HTTP_TIMEOUT_MS)])
        : AbortSignal.timeout(PRECHECK_HTTP_TIMEOUT_MS);
      // tolerates: post-failure registry probe errors fall back to surfacing the primary publish error.
      const afterCheck = await inspectResolvedRegistryPackage({
        archive,
        registryUrl: resolvedSource.registryUrl,
        fetchImpl,
        signal: recoverySignal,
      }).catch(() => null);
      if (afterCheck?.status === 'verified') {
        published.push(id);
        continue;
      }
      if (afterCheck?.status === 'tarball-mismatch') {
        throw new NpmPublicationError('registry-tarball-mismatch', afterCheck.detail, {
          cause: failureCause,
        });
      }
      if (afterCheck?.status === 'metadata-only') {
        throw new NpmPublicationError('registry-metadata-only', afterCheck.detail, {
          cause: failureCause,
        });
      }
      throw new NpmPublicationError(
        'npm-publish-failed',
        `npm publish failed for ${id}: ${formatNpmCommandOutput(commandResult?.stdout ?? '', commandResult?.stderr ?? '')}`,
        { cause: failureCause },
      );
    }

    published.push(id);
  }

  /* Run visibility across ALL subjects (including reused ones) to close retry races. */
  const visibility = await Promise.all(
    archives.map((archive) =>
      waitForNpmVisibility({
        subject: archive.subject,
        registry: resolvedSource.registryUrl.origin,
        allowLoopbackHttp: resolvedSource.allowLoopbackHttp,
        ...(input.visibilityTimeoutMs !== undefined
          ? { timeoutMs: input.visibilityTimeoutMs }
          : {}),
        ...(input.visibilityPollIntervalMs !== undefined
          ? { pollIntervalMs: input.visibilityPollIntervalMs }
          : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        fetch: fetchImpl,
        ...(input.dependencies?.pause ? { pause: input.dependencies.pause } : {}),
        ...(input.dependencies?.now ? { now: input.dependencies.now } : {}),
        ...(input.dependencies?.onProgress
          ? { onProgress: input.dependencies.onProgress }
          : {}),
      }),
    ),
  );

  return PublishTrustedNpmResultSchema.parse({
    published,
    reused,
    visibility,
  });
}
