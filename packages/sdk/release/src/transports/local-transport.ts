import { chmod, copyFile, cp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Actor } from '../../../src/actor.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import type { ReleaseOperatorTiming } from '../../../src/release-observability.ts';
import {
  LAUNCHER_REFUSAL_FILE,
  LAUNCHER_REFUSAL_FILE_ENVIRONMENT,
  readLauncherRefusal,
} from '../artifact/launcher-refusal.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import { installedEffectiveConfig } from '../engine/stages/activation-route-surface.ts';
import type { RevisionPublicationReceiptContext } from '../node/revision/revision-contract.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { LocalStageProgress } from '../progress/local-stage-progress.ts';
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import { TRANSPORT_ARTIFACT_DIRECTORY } from './artifact-channel.ts';
import { deliverArtifactLocally } from './artifact-delivery.ts';
import { defaultTransportExecutables, type TransportExecutables } from './executables.ts';
import {
  ephemeralStagingRoot,
  transferredArtifactFiles,
  transportCarriesArtifact,
} from './portable-staging.ts';
import { preparePortableArtifact, runDirect } from './portable-transport.ts';
import { shouldShipFullSourceBundle } from './repository.ts';
import { siteAddressCheckOf } from './site-address-check.ts';

/** Prepare source/install/generate on production without gates or activation. */
export async function prewarmDeployTransport(input: {
  config: ReleaseDeployConfig;
  sha: string;
  activeSha: string | null;
  plan: ComponentReleasePlan;
  snapshot?: { baseSha: string; parentSha: string; branch: string };
  lineageAnchorSha?: string;
  executables?: Partial<TransportExecutables>;
  /**
   * Stops the prewarm of a release that will not happen. Checked between its steps and passed to
   * every command that reaches the node, so a release refused by its gates does not go on
   * building, staging or preparing a candidate on production after the operator was told it stopped.
   */
  signal?: AbortSignal;
}): Promise<void> {
  const { signal, ...prepared } = input;
  const executables = { ...defaultTransportExecutables, ...input.executables };
  signal?.throwIfAborted();
  const fullBundle = await shouldShipFullSourceBundle({
    config: input.config,
    mode: 'direct',
    sha: input.sha,
    activeSha: input.activeSha,
    snapshot: input.snapshot ?? null,
    ssh: executables.ssh,
    ...(signal ? { signal } : {}),
  });
  signal?.throwIfAborted();
  await preparePortableArtifact({
    ...prepared,
    ...(fullBundle ? { fullBundle: true } : {}),
  });
  signal?.throwIfAborted();
  await runDirect({
    ...prepared,
    executables,
    transportRunId: `prewarm-${input.sha}`,
    withGateEvidence: false,
    lifecycleMode: 'prewarm',
    ...(signal ? { signal } : {}),
  });
}

export async function runLocal(input: {
  config: ReleaseDeployConfig;
  sha: string;
  invocationId: string;
  activeSha: string | null;
  plan: ComponentReleasePlan;
  executables: TransportExecutables;
  snapshot?: { baseSha: string; parentSha: string; branch: string };
  lineageAnchorSha?: string;
  publication?: RevisionPublicationReceiptContext;
  releaseIntent?: ReleaseIntentDeclaration;
  actor?: Actor;
  operatorTiming?: ReleaseOperatorTiming;
}): Promise<void> {
  // The project keeps its artifact directory; the launcher runs from a removable copy.
  const stagingRoot = ephemeralStagingRoot();
  await mkdirExactMode(stagingRoot, { mode: 0o700, recursive: true });
  try {
    const carriesArtifact = await transportCarriesArtifact(input.config.artifactRoot);
    for (const name of await transferredArtifactFiles(
      input.config.artifactRoot,
      false,
      input.publication !== undefined,
      input.releaseIntent !== undefined,
      {
        withActor: input.actor !== undefined,
        withOperatorTiming: input.operatorTiming !== undefined,
      },
    )) {
      const source = path.join(input.config.artifactRoot, name);
      const destination = path.join(stagingRoot, name);
      if ((await stat(source)).isDirectory()) {
        await cp(source, destination, { recursive: true });
        continue;
      }
      await copyFile(source, destination);
    }
    if (carriesArtifact) {
      const site = siteAddressCheckOf(input.config);
      await deliverArtifactLocally({
        artifactRoot: input.config.artifactRoot,
        stagingRoot,
        runtimeRoot: releaseRuntimeRoot(input.config.project),
        ...(site
          ? {
              site: { ...site, effectiveConfig: installedEffectiveConfig },
            }
          : {}),
      });
    }
    await chmod(path.join(stagingRoot, 'release-launcher.sh'), 0o755);
    const progress = activeReleaseProgress();
    const stages = progress
      ? new LocalStageProgress(
          progress,
          releaseRuntimeRoot(input.config.project),
          input.invocationId,
          input.sha,
        )
      : null;
    await runStageCommand({
      command: input.executables.bash,
      args: [
        path.join(stagingRoot, 'release-launcher.sh'),
        '--sha',
        input.sha,
        '--transport-run-id',
        `local-${input.invocationId}`,
        '--invocation-id',
        input.invocationId,
        '--plan-file',
        path.join(stagingRoot, 'release-plan.json'),
        ...(input.publication
          ? ['--publication-file', path.join(stagingRoot, 'publication.json')]
          : []),
        ...(input.releaseIntent
          ? ['--release-intent-file', path.join(stagingRoot, 'release-intent.json')]
          : []),
        ...(input.actor ? ['--actor-file', path.join(stagingRoot, 'actor.json')] : []),
        ...(input.operatorTiming
          ? ['--operator-timing-file', path.join(stagingRoot, 'operator-timing.json')]
          : []),
        ...(input.snapshot
          ? [
              '--snapshot-base',
              input.snapshot.baseSha,
              '--snapshot-parent',
              input.snapshot.parentSha,
            ]
          : []),
        ...(input.lineageAnchorSha ? ['--lineage-anchor', input.lineageAnchorSha] : []),
        '--source-bundle',
        path.join(stagingRoot, 'source.bundle'),
        ...(carriesArtifact
          ? ['--release-artifact', path.join(stagingRoot, TRANSPORT_ARTIFACT_DIRECTORY)]
          : []),
      ],
      cwd: input.config.projectRoot,
      env: {
        [LAUNCHER_REFUSAL_FILE_ENVIRONMENT]: path.join(
          stagingRoot,
          LAUNCHER_REFUSAL_FILE,
        ),
      },
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    })
      .catch(async (error: unknown) => {
        /* A run refused before the engine admitted it leaves no attempt; its runner left the words. */
        const refusal = await readLauncherRefusal(stagingRoot);
        throw refusal ? new Error(refusal.detail, { cause: error }) : error;
      })
      .finally(() => stages?.finish());
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}
