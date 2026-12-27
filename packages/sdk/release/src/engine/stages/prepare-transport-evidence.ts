import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  describeArtifactGateReceipt,
  judgeArtifactGateReceipt,
} from '../../artifact/artifact-gate-receipt.ts';
import { resolveBuildMode } from '../../build/build-mode.ts';
import {
  FULL_PROJECT_GATE,
  partitionReleaseGatesByExecution,
} from '../../contract/commands.ts';
import {
  assertDirectGateEvidenceIntact,
  directGateDeclarationDigest,
  exactSourceDigest,
} from '../../transports/direct-gate-evidence.ts';
import type { ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import {
  readArtifactGateReceipt,
  readReleaseArtifactManifest,
} from '../release-artifact.ts';
import type { ReleaseGateEvidence, TransportGateEvidence } from '../schema-core.ts';

export async function adoptedArtifactGateEvidence(
  artifactRoot: string,
  options: Pick<ReleaseOptions, 'plan'>,
): Promise<ReleaseGateEvidence> {
  const manifest = await readReleaseArtifactManifest(artifactRoot);
  const verdict = judgeArtifactGateReceipt({
    receipt: await readArtifactGateReceipt(artifactRoot),
    artifactDigest: manifest.identity.digest,
    contentDigest: manifest.contentDigest,
  });
  if (verdict.status === 'refused') {
    throw new Error(`release-artifact-refused: ${verdict.reason}: ${verdict.detail}`);
  }
  assertArtifactGatesCoverPlan(options.plan?.gates, verdict.receipt.gates);
  return {
    mode: 'artifact-receipt',
    reason: describeArtifactGateReceipt(verdict.receipt),
    gates: [...verdict.receipt.gates],
    artifactDigest: verdict.receipt.artifactDigest,
    contentDigest: verdict.receipt.contentDigest,
    ranOn: { ...verdict.receipt.ranOn },
    completedAt: verdict.receipt.completedAt,
  };
}

/**
 * An artifact's receipt covers the gates this release plans, or the whole project gate.
 *
 * The receipt names what the producer ran, and the receiving node plans from its own committed
 * configuration: an artifact gated by a subset of what the node plans would be accepted on less
 * proof than the node asks of every other release. A receipt that carries the whole project gate
 * covers everything the plan can name.
 */
export function assertArtifactGatesCoverPlan(
  plannedGates: readonly string[] | undefined,
  executedGates: readonly string[],
): void {
  const executed = new Set(executedGates);
  if (executed.has(FULL_PROJECT_GATE)) return;
  const missing = (plannedGates ?? [FULL_PROJECT_GATE]).filter(
    (gate) => !executed.has(gate),
  );
  if (missing.length > 0)
    throw new Error(
      `release-artifact-refused: artifact-gates-missing: the artifact was gated by ${[...executed].join(', ') || 'no gate'} and this release plans ${missing.join(', ')} as well`,
    );
}

/**
 * A build that happens here is proven here.
 *
 * Hosted evidence covers a checkout of the same revision on another machine.
 * For a portable artifact that is enough, because the bytes that serve are the
 * bytes that were checked and their identity says so. A `build-in-place` build
 * is defined by depending on this machine — its data, its adapters, its
 * database — so the build the hosted runner proved is not the build this node
 * will activate, and accepting that evidence would file proof of one artifact
 * against another. The hosted run stays, as the witness it is, and the node
 * runs the gates on the candidate it is about to build and serve.
 */
export function evidenceCoversActivatedBytes(options: ReleaseOptions): boolean {
  return (
    Boolean(options.releaseArtifact) ||
    resolveBuildMode(options.project) === 'portable-artifact'
  );
}

/**
 * Accept or refuse gate evidence produced by the transport run itself.
 *
 * Acceptance is fail-closed on every axis: present-but-wrong evidence is an
 * error, never a silent fallback to candidate execution — evidence that does
 * not match its own release means the pipeline that produced it is broken.
 * Binding the provenance run id to the launcher's transport run id is what
 * keeps this class closed: only the run that executed the gates can also be
 * the run driving this release, and a direct or local deploy carries a
 * transport run id no CI evidence can name.
 */
export async function acceptTransportGateEvidence(
  options: ReleaseOptions,
  layout: ReleaseLayout,
): Promise<TransportGateEvidence | null> {
  const evidence = options.gateEvidence;
  if (!evidence) return null;
  if (evidence.sha !== options.sha) {
    throw new Error(
      `Transport gate evidence is for ${evidence.sha}, this release is ${options.sha}`,
    );
  }
  if (!options.transportRunId || evidence.provenance.runId !== options.transportRunId) {
    throw new Error(
      `Transport gate evidence belongs to run ${evidence.provenance.runId}, this release is driven by ${options.transportRunId ?? 'no transport run'}`,
    );
  }
  if (evidence.schemaVersion === 3) {
    assertDirectGateEvidenceIntact(evidence);
    if (
      !options.invocationId ||
      evidence.provenance.invocationId !== options.invocationId
    ) {
      throw new Error('Direct gate evidence invocation identity mismatch');
    }
    if (!options.runnerSha256 || evidence.runnerSha256 !== options.runnerSha256) {
      throw new Error('Direct gate evidence runner identity mismatch');
    }
    const sourceDigest = await exactSourceDigest({
      repositoryRoot: layout.repositoryRoot,
      sha: options.sha,
    });
    if (sourceDigest !== evidence.sourceDigest) {
      throw new Error('Direct gate evidence source digest mismatch');
    }
    if (!options.plan) throw new Error('Direct gate evidence requires a component plan');
    const declared = partitionReleaseGatesByExecution(
      options.project,
      options.plan,
    ).source;
    if (
      declared.length !== evidence.gates.length ||
      declared.some((gate, index) => gate !== evidence.gates[index])
    ) {
      throw new Error('Direct gate evidence does not match the declared source gate set');
    }
    const planDigest = directGateDeclarationDigest({
      project: options.project,
      sourceDigest,
      runnerSha256: evidence.runnerSha256,
      toolIdentity: evidence.toolIdentity,
    });
    if (planDigest !== evidence.gatePlanDigest) {
      throw new Error('Direct gate evidence plan or toolchain mismatch');
    }
    return evidence;
  }
  if (evidence.schemaVersion === 4) {
    if (
      evidence.provenance.kind === 'direct-operator' &&
      evidence.provenance.invocationId !== options.invocationId
    )
      throw new Error('Direct gate evidence invocation identity mismatch');
    const { evidenceDigest, ...content } = evidence;
    if (canonicalDigest(content) !== evidenceDigest)
      throw new Error('Transport gate evidence digest mismatch');
    if (!options.runnerSha256 || options.runnerSha256 !== evidence.runnerSha256)
      throw new Error('Transport gate evidence runner identity mismatch');
    const sourceDigest = await exactSourceDigest({
      repositoryRoot: layout.repositoryRoot,
      sha: options.sha,
    });
    if (sourceDigest !== evidence.sourceDigest)
      throw new Error('Transport gate evidence source digest mismatch');
    if (
      directGateDeclarationDigest({
        project: options.project,
        sourceDigest,
        runnerSha256: evidence.runnerSha256,
        toolIdentity: evidence.toolIdentity,
      }) !== evidence.gatePlanDigest
    )
      throw new Error('Transport gate evidence declaration or toolchain mismatch');
    const declared = options.plan
      ? partitionReleaseGatesByExecution(options.project, options.plan).source
      : options.project.componentCommands
        ? Object.entries(options.project.componentCommands.gates)
            .filter(([, gate]) => gate.execution === 'source')
            .map(([id]) => id)
        : [FULL_PROJECT_GATE];
    if (declared.some((id) => !evidence.gates.includes(id)))
      throw new Error('Transport gate evidence is missing source prerequisites');
    const allowed = new Set(
      options.project.componentCommands
        ? Object.entries(options.project.componentCommands.gates)
            .filter(([, gate]) => gate.execution === 'source')
            .map(([id]) => id)
        : [FULL_PROJECT_GATE],
    );
    if (evidence.gates.some((id) => !allowed.has(id)))
      throw new Error('Transport gate evidence contains non-source gates');
    return evidence;
  }
  const planned = options.plan?.gates ?? [FULL_PROJECT_GATE];
  const executed = new Set(evidence.gates);
  if (!executed.has(FULL_PROJECT_GATE)) {
    const missing = planned.filter((gate) => !executed.has(gate));
    if (missing.length > 0) {
      throw new Error(`Transport gate evidence is missing gates: ${missing.join(', ')}`);
    }
  }
  return evidence;
}
