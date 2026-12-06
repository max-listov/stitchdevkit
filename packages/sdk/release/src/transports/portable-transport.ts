import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/index.ts';
import type { ReleaseActor } from '../../../src/release-actor.ts';
import type { ReleaseOperatorTiming } from '../../../src/release-observability.ts';
import type { ArtifactIdentity } from '../artifact/artifact-identity-contract.ts';
import {
  buildReleaseArtifact,
  releaseArtifactFiles,
  releaseArtifactTransferFiles,
  writeArtifactChecksums,
} from '../artifact/bundle.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { ReleaseControlStatusSchema } from '../engine/control.ts';
import type { RevisionPublicationReceiptContext } from '../node/revision/revision-contract.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type { ExecutedGateEvidence } from '../plan/gate-execution.ts';
import { canonicalJsonForRelease } from '../release/canonical-json-refusal.ts';
import type { ReleaseIntentDeclaration } from '../release/intent-evidence.ts';
import {
  type Pm2PredecessorReplacementRequest,
  Pm2PredecessorReplacementRequestsSchema,
} from '../supervisor/pm2-predecessor-replacement-contract.ts';
import {
  stageTransportArtifact,
  TRANSPORT_ARTIFACT_DIRECTORY,
} from './artifact-channel.ts';
import {
  ARTIFACT_STREAM_SCRIPT,
  deliverArtifactOverSsh,
  TRANSPORT_ARTIFACT_METADATA,
} from './artifact-delivery.ts';
import {
  type DirectSourceGateRun,
  runnerDigest,
  sealDirectGateEvidence,
} from './direct-gate-evidence.ts';
import type { TransportExecutables } from './executables.ts';
import { observeDirectReleaseInvocation } from './launcher-observation.ts';
import { controlStatusNodeScript } from './portable-userland.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { createExactSourceBundle } from './repository.ts';
import { siteAddressCheckOf } from './site-address-check.ts';
import { type SshTarget, targetSsh } from './target-ssh.ts';
import { TransportSteps } from './transport-steps.ts';

export async function preparePortableArtifact(input: {
  config: ReleaseDeployConfig;
  sha: string;
  activeSha: string | null;
  plan: ComponentReleasePlan;
  gateEvidencePath?: string;
  directGateRun?: { run: DirectSourceGateRun; invocationId: string };
  publication?: RevisionPublicationReceiptContext;
  releaseIntent?: ReleaseIntentDeclaration;
  actor?: ReleaseActor;
  operatorTiming?: ReleaseOperatorTiming;
  predecessorReplacements?: readonly Pm2PredecessorReplacementRequest[];
  snapshot?: { baseSha: string; parentSha: string; branch: string };
  /** Built bytes travel inside the checksummed directory instead of a second build. */
  artifact?: {
    identity: ArtifactIdentity;
    /** The declared inputs behind the identity, so a receiving node can name a mismatch. */
    buildInputFingerprints?: Readonly<Record<string, string>> | undefined;
    /** Evidence the gates ran on these bytes here; the receiving node runs none. */
    gates: ExecutedGateEvidence;
  };
}): Promise<void> {
  const predecessorReplacements = input.predecessorReplacements
    ? Pm2PredecessorReplacementRequestsSchema.parse(input.predecessorReplacements)
    : undefined;
  // Hold evidence before rebuilding its possible source directory; its bytes and digest stay exact.
  if (input.gateEvidencePath && input.directGateRun) {
    throw new Error('Transport artifact cannot carry two gate evidence producers');
  }
  let gateEvidenceBytes = input.gateEvidencePath
    ? await readFile(input.gateEvidencePath)
    : null;
  await buildReleaseArtifact(input.config, input.sha);
  if (input.directGateRun) {
    const evidence = sealDirectGateEvidence({
      run: input.directGateRun.run,
      project: input.config.project,
      plan: input.plan,
      sha: input.sha,
      invocationId: input.directGateRun.invocationId,
      runnerSha256: await runnerDigest(
        path.join(input.config.artifactRoot, 'release-runner.js'),
      ),
    });
    gateEvidenceBytes = Buffer.from(
      `${canonicalJsonForRelease(evidence, { subject: 'direct-gate-evidence', stage: 'artifact' })}\n`,
    );
  }
  await createExactSourceBundle(
    input.config,
    input.sha,
    input.activeSha,
    input.snapshot
      ? { baseSha: input.snapshot.baseSha, parentSha: input.snapshot.parentSha }
      : null,
  );
  await writeFile(
    path.join(input.config.artifactRoot, 'release-plan.json'),
    `${canonicalJsonForRelease(input.plan, { subject: 'release-plan', stage: 'artifact' })}\n`,
  );
  if (gateEvidenceBytes) {
    await writeFile(
      path.join(input.config.artifactRoot, 'gate-evidence.json'),
      gateEvidenceBytes,
    );
  }
  if (input.publication) {
    await writeFile(
      path.join(input.config.artifactRoot, 'publication.json'),
      `${canonicalJsonForRelease(input.publication, { subject: 'publication', stage: 'artifact' })}\n`,
    );
  }
  if (input.releaseIntent) {
    await writeFile(
      path.join(input.config.artifactRoot, 'release-intent.json'),
      `${canonicalJsonForRelease(input.releaseIntent, { subject: 'release-intent', stage: 'artifact' })}\n`,
    );
  }
  if (input.actor) {
    await writeFile(
      path.join(input.config.artifactRoot, 'actor.json'),
      `${canonicalJsonForRelease(input.actor, { subject: 'release-actor', stage: 'artifact' })}\n`,
    );
  }
  if (input.operatorTiming) {
    await writeFile(
      path.join(input.config.artifactRoot, 'operator-timing.json'),
      `${canonicalJsonForRelease(input.operatorTiming, { subject: 'operator-timing', stage: 'artifact' })}\n`,
    );
  }
  if (predecessorReplacements) {
    await writeFile(
      path.join(input.config.artifactRoot, 'predecessor-replacements.json'),
      `${canonicalJsonForRelease(predecessorReplacements, { subject: 'predecessor-replacements', stage: 'artifact' })}\n`,
    );
  }
  const staging = input.artifact
    ? await stageTransportArtifact({
        project: input.config.project,
        artifactRoot: input.config.artifactRoot,
        identity: input.artifact.identity,
        gates: input.artifact.gates,
        ...(input.artifact.buildInputFingerprints
          ? { buildInputFingerprints: input.artifact.buildInputFingerprints }
          : {}),
      })
    : null;
  if (staging?.status === 'refused') {
    throw new Error(`${staging.reason}: ${staging.detail}`);
  }
  /*
   * Of the built bytes the checksums name the manifest and the gate receipt, not each file: the
   * manifest carries every file's digest and the receiver proves every byte against it, and a
   * list of the files that travel cannot be written before the node has said which it holds.
   */
  await writeArtifactChecksums(input.config.artifactRoot, [
    ...(await releaseArtifactFiles(input.config.artifactRoot)),
    'source.bundle',
    'release-plan.json',
    ...(gateEvidenceBytes ? ['gate-evidence.json'] : []),
    ...(input.publication ? ['publication.json'] : []),
    ...(input.releaseIntent ? ['release-intent.json'] : []),
    ...(input.actor ? ['actor.json'] : []),
    ...(input.operatorTiming ? ['operator-timing.json'] : []),
    ...(predecessorReplacements ? ['predecessor-replacements.json'] : []),
    ...(staging ? TRANSPORT_ARTIFACT_METADATA : []),
  ]);
}

/**
 * The launcher's files, including invocation evidence covered by its checksums. The built bytes
 * are not among them: they reach the staging by the artifact delivery, which sends what the node
 * lacks.
 */
export async function transferredArtifactFiles(
  root: string,
  withGateEvidence: boolean,
  withPublication: boolean,
  withReleaseIntent: boolean,
  withPredecessorReplacements = false,
  extras?: { withActor?: boolean; withOperatorTiming?: boolean },
): Promise<string[]> {
  return [
    ...(await releaseArtifactTransferFiles(root)),
    'source.bundle',
    'release-plan.json',
    ...(withGateEvidence ? ['gate-evidence.json'] : []),
    ...(withPublication ? ['publication.json'] : []),
    ...(withReleaseIntent ? ['release-intent.json'] : []),
    ...(extras?.withActor ? ['actor.json'] : []),
    ...(extras?.withOperatorTiming ? ['operator-timing.json'] : []),
    ...(withPredecessorReplacements ? ['predecessor-replacements.json'] : []),
  ];
}

/** Whether this prepared transport directory carries built bytes. */
export async function transportCarriesArtifact(artifactRoot: string): Promise<boolean> {
  const entry = await orNullWhenAbsent(() =>
    stat(path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY)),
  );
  return entry?.isDirectory() === true;
}

/** Both transports use an ephemeral directory the launcher verifies and removes. */
export function ephemeralStagingRoot(): string {
  return `/tmp/stitchdevkit-release-${process.pid}-${Date.now()}`;
}

/**
 * Make the staging directory on the node and put the launcher's files there, with the artifact's
 * description when one travels, through one ssh connection as one tar stream.
 *
 * They went as three commands — `install -d`, `scp -r` of the launcher's files, `scp` of the
 * description — and `scp` (the SFTP protocol since OpenSSH 9) pays several round trips for every
 * file and a connection for every call: a site released from a Mac spent 15 s on 4.7 MB of launcher
 * files and 3.6 s on a 400 KB description, where one stream of the same bytes takes a fraction.
 */
async function stageOnNode(input: {
  artifactRoot: string;
  projectRoot: string;
  target: SshTarget;
  remoteRoot: string;
  names: readonly string[];
  artifactDirectory: string | null;
  executables: Pick<TransportExecutables, 'ssh' | 'bash'>;
  signal?: AbortSignal;
}): Promise<void> {
  const list = path.join(input.artifactRoot, 'release-launcher.travel');
  await writeFile(list, input.names.map((name) => `${name}\0`).join(''));
  try {
    const unpack = await targetSsh({
      ssh: input.executables.ssh,
      target: input.target,
      remote: buildRemoteShellCommand([
        'sh',
        '-c',
        'install -d -m 700 "$1" && { [ -z "$2" ] || install -d -m 700 "$2"; } && exec tar -xf - --no-same-owner -C "$1"',
        'launcher-staging',
        input.remoteRoot,
        input.artifactDirectory ?? '',
      ]),
    });
    await runStageCommand({
      command: input.executables.bash,
      args: [
        '-c',
        ARTIFACT_STREAM_SCRIPT,
        'launcher-staging',
        input.artifactRoot,
        list,
        unpack.command,
        ...unpack.args,
      ],
      cwd: input.projectRoot,
      descendants: unpack.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      signal: input.signal,
    });
  } finally {
    await rm(list, { force: true });
  }
}

export async function runDirect(input: {
  config: ReleaseDeployConfig;
  sha: string;
  activeSha: string | null;
  plan: ComponentReleasePlan;
  executables: TransportExecutables;
  transportRunId: string;
  invocationId?: string;
  withGateEvidence: boolean;
  publication?: RevisionPublicationReceiptContext;
  releaseIntent?: ReleaseIntentDeclaration;
  actor?: ReleaseActor;
  operatorTiming?: ReleaseOperatorTiming;
  predecessorReplacements?: readonly Pm2PredecessorReplacementRequest[];
  snapshot?: { baseSha: string; parentSha: string; branch: string };
  lifecycleMode?: 'auto' | 'prewarm';
  lineageAnchorSha?: string;
  /** Called immediately before invoking the remote production launcher. */
  onLauncherInvoked?: () => void;
  /**
   * Ends the run between its steps and stops the command in flight. Only a prewarm is given one:
   * a release's launch belongs to production once invoked. The staging is removed either way.
   */
  signal?: AbortSignal;
}): Promise<void> {
  const { signal } = input;
  if (input.lifecycleMode === 'prewarm' && input.predecessorReplacements !== undefined)
    throw new Error('Prewarm does not accept predecessor replacements');
  const remoteRoot = ephemeralStagingRoot();
  const carriesArtifact = await transportCarriesArtifact(input.config.artifactRoot);
  let productionOwnsStaging = false;
  const steps = new TransportSteps();
  /*
   * From the first byte the staging may exist on the node, so every way out before the launcher
   * takes it removes it: a transfer that fails partway left the files it had copied, a launcher and
   * its checksums with nothing to run, in the node's /tmp for good.
   */
  try {
    const names = await transferredArtifactFiles(
      input.config.artifactRoot,
      input.withGateEvidence,
      input.publication !== undefined,
      input.releaseIntent !== undefined,
      input.predecessorReplacements !== undefined,
      {
        withActor: input.lifecycleMode !== 'prewarm' && input.actor !== undefined,
        withOperatorTiming:
          input.lifecycleMode !== 'prewarm' && input.operatorTiming !== undefined,
      },
    );
    signal?.throwIfAborted();
    await steps.time('node staging', () =>
      stageOnNode({
        artifactRoot: input.config.artifactRoot,
        projectRoot: input.config.projectRoot,
        target: input.config.project,
        remoteRoot,
        names: carriesArtifact ? [...names, ...TRANSPORT_ARTIFACT_METADATA] : names,
        artifactDirectory: carriesArtifact
          ? `${remoteRoot}/${TRANSPORT_ARTIFACT_DIRECTORY}`
          : null,
        executables: input.executables,
        ...(signal ? { signal } : {}),
      }),
    );
    if (carriesArtifact) {
      signal?.throwIfAborted();
      const site = siteAddressCheckOf(input.config);
      await deliverArtifactOverSsh({
        artifactRoot: input.config.artifactRoot,
        projectRoot: input.config.projectRoot,
        target: input.config.project,
        remoteRoot,
        executables: input.executables,
        steps,
        descriptionStaged: true,
        ...(site ? { site } : {}),
      });
    }
    signal?.throwIfAborted();
    const control = await targetSsh({
      ssh: input.executables.ssh,
      target: input.config.project,
      remote: buildRemoteShellCommand([
        'bash',
        '-c',
        controlStatusNodeScript(remoteRoot),
      ]),
    });
    const controlStatus = await steps.time('release control', () =>
      runStageCommand({
        command: control.command,
        args: control.args,
        cwd: input.config.projectRoot,
        descendants: control.descendants,
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        signal,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      }),
    );
    if (controlStatus.exitCode !== 0) {
      throw new Error(controlStatus.stderr || 'Failed to inspect active release control');
    }
    const controlStatusEvidence = ReleaseControlStatusSchema.parse(
      JSON.parse(controlStatus.stdout),
    );
    if (controlStatusEvidence.status === 'running') {
      const control = controlStatusEvidence.control;
      if (control.sha === input.sha) {
        throw new Error(
          `Release already in flight: ${control.sha} attempt=${control.attemptId} pid=${control.pid} stage=${control.stage}`,
        );
      }
      console.log(
        `→ waiting for active release ${control.sha} attempt=${control.attemptId} stage=${control.stage}`,
      );
    } else if (controlStatusEvidence.status === 'publisher-gone') {
      const control = controlStatusEvidence.control;
      console.log(
        `→ prior publisher is gone: ${control.sha} attempt=${control.attemptId} stage=${control.stage} last-progress=${controlStatusEvidence.lastProgressAt}`,
      );
    }
    if (input.lifecycleMode !== 'prewarm' && !input.invocationId) {
      throw new Error('A direct release requires an invocation ID');
    }
    signal?.throwIfAborted();
    const launch = await targetSsh({
      ssh: input.executables.ssh,
      target: input.config.project,
      remote: buildRemoteShellCommand([
        'bash',
        `${remoteRoot}/release-launcher.sh`,
        ...(input.lifecycleMode === 'prewarm' ? [] : ['--detach']),
        '--sha',
        input.sha,
        '--transport-run-id',
        input.transportRunId,
        ...(input.invocationId ? ['--invocation-id', input.invocationId] : []),
        '--plan-file',
        `${remoteRoot}/release-plan.json`,
        ...(input.withGateEvidence
          ? ['--gate-evidence-file', `${remoteRoot}/gate-evidence.json`]
          : []),
        ...(input.publication
          ? ['--publication-file', `${remoteRoot}/publication.json`]
          : []),
        ...(input.releaseIntent
          ? ['--release-intent-file', `${remoteRoot}/release-intent.json`]
          : []),
        ...(input.lifecycleMode !== 'prewarm' && input.actor
          ? ['--actor-file', `${remoteRoot}/actor.json`]
          : []),
        ...(input.lifecycleMode !== 'prewarm' && input.operatorTiming
          ? ['--operator-timing-file', `${remoteRoot}/operator-timing.json`]
          : []),
        ...(input.predecessorReplacements
          ? [
              '--predecessor-replacements-file',
              `${remoteRoot}/predecessor-replacements.json`,
            ]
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
        ...(input.lifecycleMode === 'prewarm' ? ['--mode', 'prewarm'] : []),
        '--source-bundle',
        `${remoteRoot}/source.bundle`,
        ...(carriesArtifact
          ? ['--release-artifact', `${remoteRoot}/${TRANSPORT_ARTIFACT_DIRECTORY}`]
          : []),
      ]),
    });
    input.onLauncherInvoked?.();
    // A lost SSH acknowledgement cannot revoke production ownership.
    productionOwnsStaging = input.lifecycleMode !== 'prewarm';
    await steps.time('launch', () =>
      runStageCommand({
        command: launch.command,
        args: launch.args,
        cwd: input.config.projectRoot,
        descendants:
          input.lifecycleMode === 'prewarm'
            ? 'terminate-after-leader'
            : {
                leave:
                  'the detached launcher is the release itself and outlives the command that starts it',
              },
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
        signal,
      }),
    );
    if (input.lifecycleMode !== 'prewarm') {
      if (!input.invocationId) {
        throw new Error('A direct release requires an invocation ID');
      }
      productionOwnsStaging = true;
      console.log(`→ production accepted release invocation ${input.invocationId}`);
      const invocationId = input.invocationId;
      await steps.time('node release', () =>
        observeDirectReleaseInvocation({
          config: input.config,
          sha: input.sha,
          invocationId,
          ssh: input.executables.ssh,
        }),
      );
    }
  } finally {
    if (!productionOwnsStaging) {
      const remove = await targetSsh({
        ssh: input.executables.ssh,
        target: input.config.project,
        remote: buildRemoteShellCommand(['rm', '-rf', remoteRoot]),
      });
      const cleanup = await runStageCommand({
        command: remove.command,
        args: remove.args,
        cwd: input.config.projectRoot,
        descendants: remove.descendants,
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (cleanup.exitCode !== 0)
        console.error(`Remote artifact cleanup failed: ${cleanup.stderr}`);
    }
    const said = steps.describe();
    if (said !== null) console.log(said);
  }
}
