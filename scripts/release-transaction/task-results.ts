import path from 'node:path';
import {
  assertPackedPackageContract,
  canonicalDigest,
  DEVKIT_PACKAGE_NAME,
  readSuiteManifest,
} from 'stitchdevkit';
import {
  appendTaskResultBuildEvidence,
  appendTaskResultPublicationEvidence,
  freezeTaskResultPackageBuild,
  verifyPublishedOriginTaskResults,
} from 'stitchdevkit/release/artifacts';
import {
  discardedThrough,
  roots,
} from '../../packages/sdk/release/src/node/observation/observation-journal-layout.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
  publicationEventId,
} from '../../packages/sdk/release/src/publication/observation.ts';
import { findPublicationRuns } from '../../packages/sdk/release/src/publication/runs-read.ts';
import { verifyTaskResultBuildProof } from '../../packages/sdk/release/src/task-result/task-result-build.ts';
import { readDurableTaskResultPublicationEvent } from '../../packages/sdk/release/src/task-result/task-result-chain.ts';
import { taskResultArchiveDigest } from '../../packages/sdk/release/src/task-result/task-result-package.ts';
import type { TransactionContext } from './context.ts';
import { publicationIdentityFromDeclaration } from './publication-identity.ts';
import { candidateReleaseIntent } from './publication-intent.ts';
import { readRecordedState } from './recorded-state.ts';
import { candidateTaskResults } from './task-result-intent.ts';

const PACKAGE_STAGES = ['package-build', 'package-published'];
function packageInvocation(parent: string, name: string): string {
  const hex = canonicalDigest({ parent, name });
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
async function packageRuns(tx: TransactionContext, invocationId: string) {
  const accepted = await candidateTaskResults(tx.profile);
  const state = await readRecordedState(
    path.join(tx.root, 'state.json'),
    tx.environment.ownerUid,
  );
  if (state.status !== 'ok' || state.value.invocationId !== invocationId)
    throw new Error('task-result-canonical-state-unavailable');
  const compositionDigest = canonicalDigest(accepted);
  if (
    state.value.taskResultCompositionDigest !== undefined &&
    state.value.taskResultCompositionDigest !== compositionDigest
  )
    throw new Error('task-result-accepted-composition-moved');
  if (
    state.value.taskResultCompositionDigest === undefined &&
    (await discardedThrough(roots(tx.environment.publicationRoot))) > 0
  )
    throw new Error('task-result-publication-history-incomplete');
  const history = await findPublicationRuns({
    root: tx.environment.publicationRoot,
    version: tx.profile.version,
    strict: true,
  });
  if (!history.complete) throw new Error('task-result-publication-history-incomplete');
  const packageInvocations = new Set([
    packageInvocation(invocationId, DEVKIT_PACKAGE_NAME),
  ]);
  const frozen = history.runs
    .filter((run) => packageInvocations.has(run.invocationId))
    .flatMap((run) => run.evidence.taskResultBuilds ?? [])
    .map(verifyTaskResultBuildProof);
  if (frozen.some((build) => build.ownerCompositionDigest !== compositionDigest))
    throw new Error('task-result-accepted-composition-moved');
  if (!accepted.length) return [];
  const identity = await publicationIdentityFromDeclaration(tx.profile.repositoryRoot);
  const releaseIntent = await candidateReleaseIntent(tx.profile);
  const names = [
    ...new Set(accepted.flatMap((item) => item.packages.map((entry) => entry.name))),
  ];
  return names.map((name) => {
    const run: PublicationRunDeclaration = {
      identity: { ...identity, packageName: name },
      invocationId: packageInvocation(invocationId, name),
      sha: tx.profile.candidateSha,
      version: tx.profile.version,
      tag: `v${tx.profile.version}`,
      plannedStages: PACKAGE_STAGES,
      releaseIntent,
      ...(state.value.releaseContent
        ? { releaseContent: state.value.releaseContent }
        : {}),
    };
    const results = accepted.flatMap((item) =>
      item.packages
        .filter((entry) => entry.name === name)
        .map((entry) => ({
          result: item.result,
          acceptedAt: item.acceptedAt,
          acceptedSourceSha: tx.profile.candidateSha,
          includedFiles: entry.includedFiles,
        })),
    );
    const stored = history.runs.find((entry) => entry.invocationId === run.invocationId);
    const builds = stored?.evidence.taskResultBuilds?.map(verifyTaskResultBuildProof);
    if (
      stored &&
      ((stored.releaseContent !== undefined &&
        canonicalDigest(stored.releaseContent) !== canonicalDigest(run.releaseContent)) ||
        (stored.releaseIntent !== undefined &&
          canonicalDigest(stored.releaseIntent) !== canonicalDigest(run.releaseIntent)) ||
        canonicalDigest({
          identity: stored.identity,
          sha: stored.sha,
          version: stored.version,
          tag: stored.tag,
          plannedStages: stored.plannedStages,
        }) !==
          canonicalDigest({
            identity: run.identity,
            sha: run.sha,
            version: run.version,
            tag: run.tag,
            plannedStages: run.plannedStages,
          }) ||
        builds?.some(
          (build) =>
            build.project !== run.identity.projectId ||
            build.registry !== run.identity.registry ||
            build.package !== run.identity.packageName ||
            build.version !== run.version ||
            build.sourceSha !== run.sha,
        ))
    )
      throw new Error('task-result-frozen-publication-identity-moved');
    if (
      builds &&
      canonicalDigest(
        builds.map(({ result, acceptedAt, acceptedSourceSha, includedFiles }) => ({
          result,
          acceptedAt,
          acceptedSourceSha,
          includedFiles,
        })),
      ) !== canonicalDigest(results)
    )
      throw new Error('task-result-accepted-composition-moved');
    return { name, run, results, builds, compositionDigest };
  });
}
function buildEventId(run: PublicationRunDeclaration, digests: string[]): string {
  return publicationEventId({
    invocationId: run.invocationId,
    stage: 'package-build',
    state: 'running',
    transitionOrdinal: 1,
    transitionKey: `task-builds:${canonicalDigest(digests.sort())}`,
  });
}

/** No resumed publisher can change or drop an already frozen owner obligation. */
export async function assertFrozenTaskResultComposition(
  tx: TransactionContext,
  invocationId: string,
): Promise<void> {
  for (const item of await packageRuns(tx, invocationId)) {
    if (!item.builds?.length) throw new Error('task-result-frozen-composition-missing');
    const frozen = await readDurableTaskResultPublicationEvent(
      tx.environment.publicationRoot,
      buildEventId(
        item.run,
        item.builds.map((build) => build.digest),
      ),
    );
    if (
      frozen.invocationId !== item.run.invocationId ||
      frozen.sha !== item.run.sha ||
      canonicalDigest(frozen.observation) !== canonicalDigest(item.run.identity) ||
      frozen.payload.version !== item.run.version ||
      frozen.payload.state !== 'running' ||
      frozen.payload.stage !== 'package-build' ||
      frozen.payload.transitionOrdinal !== 1 ||
      canonicalDigest(
        frozen.payload.evidence.taskResultBuilds?.map(verifyTaskResultBuildProof),
      ) !== canonicalDigest(item.builds)
    )
      throw new Error('task-result-frozen-publication-event-moved');
  }
}

/** The actual native package is frozen and gated before the origin publishes any version. */
export async function freezePackedTaskResults(
  tx: TransactionContext,
  input: { invocationId: string; suiteManifestPath: string },
): Promise<void> {
  const runs = await packageRuns(tx, input.invocationId);
  if (!runs.length) return;
  const suite = await readSuiteManifest(input.suiteManifestPath);
  if (suite.sourceSha !== tx.profile.candidateSha || suite.version !== tx.profile.version)
    throw new Error('task-result-suite-identity-mismatch');
  for (const item of runs) {
    const entry = suite.packages.find((entry) => entry.name === item.name);
    if (!entry) throw new Error('task-result-suite-package-missing');
    const archivePath = path.join(path.dirname(input.suiteManifestPath), entry.archive);
    if (item.builds) {
      if (
        item.builds.some((build) => build.archiveDigest !== entry.sha256) ||
        (await taskResultArchiveDigest(archivePath)) !== entry.sha256
      )
        throw new Error('task-result-frozen-package-moved');
      continue;
    }
    const builds = await freezeTaskResultPackageBuild({
      run: item.run,
      archivePath,
      accepted: item.results,
      ownerCompositionDigest: item.compositionDigest,
      gates: [
        {
          id: 'native-package-contract',
          run: async ({ archivePath }) => {
            await assertPackedPackageContract({
              archivePath,
              expectedName: item.name,
              expectedVersion: tx.profile.version,
            });
          },
        },
      ],
    });
    await appendTaskResultBuildEvidence({
      root: tx.environment.publicationRoot,
      run: item.run,
      builds,
      transition: {
        stage: 'package-build',
        state: 'running',
        transitionOrdinal: 1,
        occurredAt: new Date().toISOString(),
      },
    });
  }
}

/** Resume uses the frozen journal entries, verifies signed published objects, and appends once. */
export async function finishPublishedTaskResults(
  tx: TransactionContext,
  input: { invocationId: string; publicKeyPem: string },
): Promise<void> {
  for (const item of await packageRuns(tx, input.invocationId)) {
    if (!item.builds?.length) throw new Error('task-result-frozen-composition-missing');
    const published = await appendPublicationEvent({
      root: tx.environment.publicationRoot,
      run: { ...item.run, evidence: { taskResultBuilds: item.builds } },
      transition: {
        stage: 'package-published',
        state: 'verified',
        transitionOrdinal: 2,
        occurredAt: new Date().toISOString(),
      },
    });
    const verification = await verifyPublishedOriginTaskResults({
      builds: item.builds,
      buildEventId: buildEventId(
        item.run,
        item.builds.map((build) => build.digest),
      ),
      publicationEventId: published.eventId,
      originRoot: tx.profile.originRoot,
      publicKeyPem: input.publicKeyPem,
    });
    if (verification.status !== 'verified')
      throw new Error(
        `task-result-origin-verification:${verification.status}:${verification.reason}`,
      );
    await appendTaskResultPublicationEvidence({
      root: tx.environment.publicationRoot,
      publicationEventId: published.eventId,
      proofs: verification.proofs,
    });
  }
}
