import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { formatNpmCommandOutput, parseNpmInstallFailure } from '../foreign-text/npm.ts';
import { runNpmFiniteCommand } from './command-runner.ts';
import {
  type NpmPublicationDependencies,
  NpmPublicationError,
  type TrustedNpmPackageSubject,
  type TrustedNpmSource,
  type VerifiedNpmPackageProvenance,
} from './contracts.ts';
import {
  assertUniqueSubjects,
  readSealedPackageArchive,
  resolveTrustedNpmSource,
} from './package-archive.ts';
import { verifyNpmAttestationIdentity } from './provenance.ts';
import { waitForNpmVisibility } from './visibility.ts';

const NPM_INSTALL_TIMEOUT_MS = 180_000;
const NPM_AUDIT_SIGNATURES_TIMEOUT_MS = 180_000;
const DEFAULT_INSTALL_MAX_ATTEMPTS = 4;
const DEFAULT_INSTALL_RETRY_DELAY_MS = 3_000;

async function withIsolatedNodeScratch<T>(
  baseDir: string | undefined,
  action: (scratchDir: string) => Promise<T>,
): Promise<T> {
  const parent = baseDir ?? os.tmpdir();
  const scratchDir = await mkdtemp(path.join(parent, 'devkit-npm-verify-'));
  await chmod(scratchDir, 0o700);
  let result: T;
  try {
    result = await action(scratchDir);
  } catch (primaryError) {
    try {
      await rm(scratchDir, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [primaryError, cleanupError],
        'npm verification failed and scratch cleanup failed',
        { cause: primaryError },
      );
    }
    throw primaryError;
  }
  await rm(scratchDir, { recursive: true, force: true });
  return result;
}

/**
 * Operator and `--verify-only` verification of published npm packages:
 *   1. Optionally waits for the 3-surface visibility barrier (`waitForVisibility !== false`).
 *   2. Installs the exact subjects into an isolated pure-Node scratch directory with an empty
 *      `--userconfig`, explicit `--registry`, and isolated `--cache`, retrying ONLY when `npm`
 *      reports `ETARGET` for one of the requested subjects (rotating cache and cleaning
 *      `node_modules`/`package-lock.json` between attempts).
 *   3. Runs `npm audit signatures` strictly once with zero retries.
 *   4. Verifies GitHub trustedPublisher metadata and full SLSA v1 provenance statements for
 *      every package, honoring per-package `source` overrides for independently versioned SDKs.
 */
export async function verifyTrustedNpmPackages(input: {
  readonly packages: readonly TrustedNpmPackageSubject[];
  readonly source: TrustedNpmSource;
  readonly waitForVisibility?: boolean;
  readonly visibilityTimeoutMs?: number;
  readonly visibilityPollIntervalMs?: number;
  readonly installMaxAttempts?: number;
  readonly installRetryDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly dependencies?: NpmPublicationDependencies;
}): Promise<VerifiedNpmPackageProvenance[]> {
  if (input.packages.length === 0) {
    throw new NpmPublicationError(
      'invalid-configuration',
      'verifyTrustedNpmPackages requires at least one package subject',
    );
  }
  assertUniqueSubjects(input.packages);
  const installMaxAttempts = input.installMaxAttempts ?? DEFAULT_INSTALL_MAX_ATTEMPTS;
  const installRetryDelayMs = input.installRetryDelayMs ?? DEFAULT_INSTALL_RETRY_DELAY_MS;
  if (!Number.isInteger(installMaxAttempts) || installMaxAttempts < 1) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `installMaxAttempts must be a positive integer: ${installMaxAttempts}`,
    );
  }
  if (!Number.isInteger(installRetryDelayMs) || installRetryDelayMs < 0) {
    throw new NpmPublicationError(
      'invalid-configuration',
      `installRetryDelayMs must be a non-negative integer: ${installRetryDelayMs}`,
    );
  }

  const baseSource = resolveTrustedNpmSource(input.source);
  const fetchImpl = input.dependencies?.fetch ?? ((url, init) => fetch(url, init));
  const runCommand = input.dependencies?.runCommand ?? runNpmFiniteCommand;
  const pauseImpl = input.dependencies?.pause ?? sleepAbortable;

  const archives = await Promise.all(
    input.packages.map((pkg) => readSealedPackageArchive(pkg)),
  );

  if (input.waitForVisibility !== false) {
    await Promise.all(
      archives.map((archive) =>
        waitForNpmVisibility({
          subject: archive.subject,
          registry: baseSource.registryUrl.origin,
          allowLoopbackHttp: baseSource.allowLoopbackHttp,
          ...(input.visibilityTimeoutMs !== undefined
            ? { timeoutMs: input.visibilityTimeoutMs }
            : {}),
          ...(input.visibilityPollIntervalMs !== undefined
            ? { pollIntervalMs: input.visibilityPollIntervalMs }
            : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          fetch: fetchImpl,
          pause: pauseImpl,
          ...(input.dependencies?.now ? { now: input.dependencies.now } : {}),
          ...(input.dependencies?.onProgress
            ? { onProgress: input.dependencies.onProgress }
            : {}),
        }),
      ),
    );
  }

  const expectedSpecs = archives.map(
    (archive) => `${archive.subject.name}@${archive.subject.version}`,
  );

  await withIsolatedNodeScratch(input.dependencies?.scratchBase, async (scratchDir) => {
    const manifestPath = path.join(scratchDir, 'package.json');
    const userConfigPath = path.join(scratchDir, 'empty.npmrc');
    await writeFile(
      manifestPath,
      `${JSON.stringify({ name: 'stitchdevkit-npm-signature-check', version: '0.0.0', private: true })}\n`,
    );
    await writeFile(userConfigPath, '');

    let activeCacheDir = path.join(scratchDir, 'npm-cache-1');
    for (let attempt = 1; attempt <= installMaxAttempts; attempt += 1) {
      input.signal?.throwIfAborted();
      activeCacheDir = path.join(scratchDir, `npm-cache-${attempt}`);
      if (attempt > 1) {
        await Promise.all([
          rm(path.join(scratchDir, 'node_modules'), { recursive: true, force: true }),
          rm(path.join(scratchDir, 'package-lock.json'), { force: true }),
          rm(path.join(scratchDir, `npm-cache-${attempt - 1}`), {
            recursive: true,
            force: true,
          }),
        ]);
      }

      const installResult = await runCommand({
        argv: [
          'npm',
          'install',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--legacy-peer-deps',
          '--prefer-online',
          '--save-exact',
          '--registry',
          baseSource.registryUrl.origin,
          '--userconfig',
          userConfigPath,
          '--cache',
          activeCacheDir,
          ...expectedSpecs,
        ],
        cwd: scratchDir,
        timeoutMs: NPM_INSTALL_TIMEOUT_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      });

      if (installResult.exitCode === 0) break;

      const classification = parseNpmInstallFailure(installResult.stderr, expectedSpecs);
      const canRetry =
        classification.kind === 'subject-etarget' && attempt < installMaxAttempts;
      if (canRetry) {
        await pauseImpl(installRetryDelayMs, input.signal);
        continue;
      }

      throw new NpmPublicationError(
        'npm-install-failed',
        `npm install failed for ${expectedSpecs.join(', ')} (classification: ${classification.kind}${classification.targetSpec ? `, target: ${classification.targetSpec}` : ''}): ${formatNpmCommandOutput(installResult.stdout, installResult.stderr)}`,
        {
          details: {
            exitCode: installResult.exitCode,
            classification: classification.kind,
            targetSpec: classification.targetSpec,
            attempt,
          },
        },
      );
    }

    /* Strictly once, zero retries: a failed signature audit is a hard verification refusal. */
    input.signal?.throwIfAborted();
    const auditResult = await runCommand({
      argv: [
        'npm',
        'audit',
        'signatures',
        '--registry',
        baseSource.registryUrl.origin,
        '--userconfig',
        userConfigPath,
        '--cache',
        activeCacheDir,
      ],
      cwd: scratchDir,
      timeoutMs: NPM_AUDIT_SIGNATURES_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (auditResult.exitCode !== 0) {
      throw new NpmPublicationError(
        'npm-audit-signatures-failed',
        `npm audit signatures failed for ${expectedSpecs.join(', ')}: ${formatNpmCommandOutput(auditResult.stdout, auditResult.stderr)}`,
        { details: { exitCode: auditResult.exitCode } },
      );
    }
  });

  const verified: VerifiedNpmPackageProvenance[] = [];
  for (const archive of archives) {
    const packageSource = resolveTrustedNpmSource(input.source, archive.subject.source);
    verified.push(
      await verifyNpmAttestationIdentity({
        archive,
        source: packageSource,
        fetchImpl,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    );
  }
  return verified;
}
