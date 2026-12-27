import path from 'node:path';
import { type CliBuildManifest, compareCliVersions } from 'stitchkit/cli';
import { commandText, requireExitZero, runFiniteCommand } from '../../../src/command.ts';
import { isolatedGitEnvironment } from '../../../src/git-environment.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { isStrictlyInside } from '../artifact/project-containment.ts';
import {
  type RetiredDeploymentHandoff,
  type RetiredHandoffLocalLocation,
  readRetiredDeploymentHandoff,
  verifyRetiredDeploymentHandoff,
} from '../deployment/retired-handoff.ts';
import { fetchRetiredDeploymentArtifactManifest } from '../deployment/retired-handoff-manifest.ts';
import { deriveArtifactManifestRelativePath } from '../deployment/retired-manifest.ts';
import { combineTimeoutSignal, raceWithAbortSignal } from './abort.ts';
import { defineReleaseArtifactChannel, type ReleaseArtifactChannel } from './contract.ts';
import {
  parseAndVerifyPublishedArtifactJson,
  readPublishedArtifact,
} from './manifest.ts';
import { assertGitWorktreeRoot } from './sources.ts';
import { artifactPublicationVerdict } from './verdict.ts';

const GIT_HEAD_TIMEOUT_MS = 15_000;
const GIT_HEAD_MAX_BYTES = 64 * 1024;

/** Result of evaluating one artifact channel in the publication lag gate. */
export interface ArtifactGateChannelResult {
  readonly id: string;
  readonly ok: boolean;
  readonly message: string;
}

/** Aggregate result of running the artifact publication gate over one or more channels. */
export interface ArtifactGateResult {
  readonly ok: boolean;
  readonly channels: readonly ArtifactGateChannelResult[];
}

/** Options for running the artifact publication gate. */
export interface RunArtifactPublicationGateOptions {
  readonly repositoryRoot?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  /** In-process override for remote SSH verification during tests. */
  readonly remoteCommand?: string;
  /** In-process override for local host-apps paths during tests. */
  readonly localLocation?: RetiredHandoffLocalLocation;
}

async function readHeadSha(
  repositoryRoot: string,
  sourceEnv?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const environment = isolatedGitEnvironment(sourceEnv);
  const worktreeRoot = await assertGitWorktreeRoot(repositoryRoot, environment);
  const outcome = await runFiniteCommand({
    argv: ['git', '--no-optional-locks', 'rev-parse', 'HEAD'],
    cwd: worktreeRoot,
    environment,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: GIT_HEAD_MAX_BYTES } },
    timeoutMs: GIT_HEAD_TIMEOUT_MS,
  });
  requireExitZero(outcome, 'git rev-parse HEAD');
  return GitShaSchema.parse(commandText(outcome, 'stdout', { trim: true }));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_DEPLOYED_COMMIT_TIMEOUT_MS = 15_000;

/** The deployed commit, or a refusal naming the channel once its deadline passes or it fails. */
async function readDeployedCommitWithin(
  channel: ReleaseArtifactChannel,
): Promise<string> {
  const signal = combineTimeoutSignal(
    channel.deployedCommitTimeoutMs ?? DEFAULT_DEPLOYED_COMMIT_TIMEOUT_MS,
  );
  try {
    return await raceWithAbortSignal(channel.readDeployedCommit(signal), signal);
  } catch (cause) {
    throw new Error(
      `${channel.label}: cannot read the deployed commit: ${errorMessage(cause)}`,
      {
        cause,
      },
    );
  }
}

/**
 * Run the artifact publication lag gate over one or more declared channels.
 * Fails closed on any I/O, manifest, version, or Git error so no silent pass occurs.
 */
export async function runArtifactPublicationGate(
  channels: ReleaseArtifactChannel | readonly ReleaseArtifactChannel[],
  options?: RunArtifactPublicationGateOptions,
): Promise<ArtifactGateResult> {
  const list = Array.isArray(channels) ? channels : [channels];
  if (list.length === 0) {
    throw new Error('At least one release artifact channel is required');
  }
  const validated = list.map((channel) => defineReleaseArtifactChannel(channel));
  const seenIds = new Set<string>();
  for (const channel of validated) {
    if (seenIds.has(channel.id)) {
      throw new Error(`Duplicate release artifact channel id: ${channel.id}`);
    }
    seenIds.add(channel.id);
  }
  const repositoryRoot = path.resolve(options?.repositoryRoot ?? process.cwd());
  const writeOut = options?.stdout ?? ((line: string) => console.log(line));
  const writeErr = options?.stderr ?? ((line: string) => console.error(line));

  let headPromise: Promise<string> | undefined;
  const resolveHead = (): Promise<string> => {
    headPromise ??= readHeadSha(repositoryRoot, options?.env);
    return headPromise;
  };
  let handoffPromise: Promise<RetiredDeploymentHandoff | null> | undefined;
  const resolveHandoff = (): Promise<RetiredDeploymentHandoff | null> => {
    handoffPromise ??= readRetiredDeploymentHandoff({
      env: options?.env,
      repositoryRoot,
    });
    return handoffPromise;
  };
  let verifiedExternalHandoffPromise: Promise<RetiredDeploymentHandoff> | undefined;
  const verifyExternalHandoff = (
    handoff: RetiredDeploymentHandoff,
  ): Promise<RetiredDeploymentHandoff> => {
    verifiedExternalHandoffPromise ??= verifyRetiredDeploymentHandoff(handoff, {
      expectedIdentity: handoff.identity,
      expectedRuntimeRoot: handoff.runtimeRoot,
      remoteCommand: options?.remoteCommand,
      localLocation: options?.localLocation,
    });
    return verifiedExternalHandoffPromise;
  };

  const results: ArtifactGateChannelResult[] = [];

  for (const channel of validated) {
    try {
      const [head, handoff] = await Promise.all([resolveHead(), resolveHandoff()]);
      let published: CliBuildManifest | null;
      let rawActiveSha: string;
      if (handoff !== null) {
        const isSelfHosted =
          channel.publication !== undefined &&
          isStrictlyInside(
            path.resolve(handoff.runtimeRoot),
            path.resolve(channel.publication.distributionDir),
          );
        if (isSelfHosted && channel.publication) {
          const relativePath = deriveArtifactManifestRelativePath(channel.manifestUrl);
          const relocated = await fetchRetiredDeploymentArtifactManifest(
            handoff,
            {
              distributionDir: channel.publication.distributionDir,
              relativePath,
            },
            {
              remoteCommand: options?.remoteCommand,
              localLocation: options?.localLocation,
            },
          );
          if (relocated.status === 'refused') {
            throw new Error(
              `${channel.label}: retired manifest unavailable (${relocated.reason}): ${relocated.detail}`,
            );
          }
          published =
            relocated.status === 'found'
              ? parseAndVerifyPublishedArtifactJson(
                  relocated.manifestText,
                  relocated.manifestPath,
                  {
                    expectedName: channel.artifactName,
                    label: channel.label,
                    requireSignature: channel.requireSignature ?? true,
                    ...(channel.trust !== undefined ? { trust: channel.trust } : {}),
                  },
                )
              : null;
          rawActiveSha = handoff.retiredReleaseSha;
        } else {
          const verifiedHandoff = await verifyExternalHandoff(handoff);
          published = await readPublishedArtifact(channel.manifestUrl, {
            expectedName: channel.artifactName,
            label: channel.label,
            requireSignature: channel.requireSignature ?? true,
            ...(channel.trust !== undefined ? { trust: channel.trust } : {}),
            ...(channel.unpublishedState !== undefined
              ? { unpublishedState: channel.unpublishedState }
              : {}),
            ...(options?.fetch ? { fetch: options.fetch } : {}),
          });
          rawActiveSha = verifiedHandoff.retiredReleaseSha;
        }
      } else {
        const [livePublished, liveActiveSha] = await Promise.all([
          readPublishedArtifact(channel.manifestUrl, {
            expectedName: channel.artifactName,
            label: channel.label,
            requireSignature: channel.requireSignature ?? true,
            ...(channel.trust !== undefined ? { trust: channel.trust } : {}),
            ...(channel.unpublishedState !== undefined
              ? { unpublishedState: channel.unpublishedState }
              : {}),
            ...(options?.fetch ? { fetch: options.fetch } : {}),
          }),
          readDeployedCommitWithin(channel),
        ]);
        published = livePublished;
        rawActiveSha = liveActiveSha;
      }

      const activeSha = GitShaSchema.parse(rawActiveSha.trim());
      const candidateVersion = channel.candidateVersion
        ? await channel.candidateVersion(repositoryRoot)
        : await channel.versionAt(head, repositoryRoot);

      const released = {
        version:
          activeSha === head && !channel.candidateVersion
            ? candidateVersion
            : await channel.versionAt(activeSha, repositoryRoot),
        commit: activeSha,
      };

      const changedSincePublished =
        published !== null &&
        compareCliVersions(candidateVersion, published.version) === 0 &&
        channel.changedSincePublished
          ? await channel.changedSincePublished(published.commit, repositoryRoot)
          : undefined;

      const verdict = artifactPublicationVerdict({
        label: channel.label,
        candidateVersion,
        published,
        released,
        publishMode: channel.publication ? 'on-activation' : 'manual',
        manualRecovery: channel.manualRecovery,
        ...(changedSincePublished !== undefined ? { changedSincePublished } : {}),
        ...(channel.versionFile !== undefined
          ? { versionFile: channel.versionFile }
          : {}),
        ...(channel.probeId !== undefined ? { probeId: channel.probeId } : {}),
      });

      const finalMessage =
        handoff !== null && verdict.ok
          ? `${verdict.message} (verified via retired deployment handoff ${activeSha.slice(0, 12)})`
          : verdict.message;
      const line = `${channel.id}: ${finalMessage}`;
      if (verdict.ok) writeOut(line);
      else writeErr(line);
      results.push({ id: channel.id, ok: verdict.ok, message: finalMessage });
    } catch (error) {
      const message = `cannot compare published artifact: ${errorMessage(error)}`;
      writeErr(`${channel.id}: ${message}`);
      results.push({ id: channel.id, ok: false, message });
    }
  }

  return {
    ok: results.every((entry) => entry.ok),
    channels: results,
  };
}
