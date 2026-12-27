import { z } from 'zod';
import { candidateGateProof } from '../../../src/accountability/attestation-check.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../../../src/consumer-dev-delivery.ts';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { assertSingleCommandDeployConfig } from '../contract/deploy-config.ts';
import { RequestedComponentsSchema } from '../plan/component-selection.ts';
import { inspectSupersededProductVersion } from '../product/product-superseded-state.ts';
import { prepareProductReleaseVersion } from '../product/product-version-preparation.ts';
import { assertReleaseConfigurationCommitted } from '../release/configuration-commit.ts';
import { resolveRequestedPlan } from '../runner/auto-deploy.ts';
import { operatorStateRoot } from '../transports/direct-gate-evidence.ts';
import { parsePlanRequest } from '../transports/plan-request.ts';
import type { DeployRequest } from '../transports/schemas.ts';
import { carrySourceGateProof } from '../transports/source-gate-proof.ts';
import { assertTargetReleaseOrigin } from '../transports/target-release-origin.ts';
import { assertTargetRuntime } from '../transports/target-runtime.ts';

export const PreparedProductReleaseSchema = z.strictObject({
  schema: z.literal('prepared-product-release/v1'),
  status: z.enum(['current', 'tagged', 'unchanged', 'bumped']),
  unitId: z.string().min(1),
  version: z.string().min(1),
  tag: z.string().min(1),
  sha: GitShaSchema,
  components: RequestedComponentsSchema.or(z.tuple([])),
  carriedNotesFrom: z.string().min(1).optional(),
});
export type PreparedProductRelease = z.infer<typeof PreparedProductReleaseSchema>;

/**
 * Admits a release name for one of `sources`: the consumer's own gate (`devkit verify
 * --gate .`) proved exactly that commit on the DevKit running this command, or nothing is named.
 * The DevKit version is read from the Quality witness, or from the attestation's verified DevKit
 * version (`stepResults` / `devkitVersion`) when the candidate's committed `.passport.json` is a
 * minimal identity/presentation passport. A refusal names the first source, the commit the release
 * stands on.
 */
export async function assertNamingGateProven(
  projectRoot: string,
  sources: readonly string[],
): Promise<void> {
  const [first, ...others] = sources;
  if (first === undefined) throw new Error('assertNamingGateProven needs a source');
  const proofs = [];
  for (const candidate of [first, ...others]) {
    const proof = await candidateGateProof({
      root: projectRoot,
      candidate,
      devkitVersion: devkitVersion(),
    });
    if (proof.status === 'proven') return;
    proofs.push(proof);
  }
  const [refused] = proofs;
  if (refused?.status !== 'refused')
    throw new Error('assertNamingGateProven read no proof');
  throw new Error(
    `release-gate-unproven: ${refused.code}: ${refused.reason}. No version, commit or tag was written. Commit what the release carries, run \`devkit verify --gate .\` on ${first.slice(0, 12)} with this DevKit, then deploy again.`,
  );
}

/**
 * Names the exact committed candidate once the consumer's gate proved its source; it performs no
 * gates, capture or runtime mutation itself.
 */
export async function prepareDeploymentCandidate(
  config: ReleaseDeployConfig,
  request: Pick<
    DeployRequest,
    'mode' | 'forceFull' | 'components' | 'contentOverwriteScopes' | 'dirty'
  >,
  executables?: { ssh?: string },
): Promise<PreparedProductRelease> {
  if (request.dirty) throw new Error('Candidate preparation requires committed source');
  await assertNoConsumerDevDeliveryForRelease(config.projectRoot);
  assertSingleCommandDeployConfig(config);
  await assertReleaseConfigurationCommitted({ runner: config });
  const product = config.project.productRelease;
  if (!product)
    throw new Error('Candidate preparation requires a declared product release');
  const { mode } = request;
  // The invocation grant is for deployment, never for planning or naming.
  const { plan, headSha, productionKnown, lineageAnchorSha } = await resolveRequestedPlan(
    config,
    {
      mode: request.mode,
      forceFull: request.forceFull,
      components: request.components,
      contentOverwriteScopes: request.contentOverwriteScopes,
      dirty: false,
    },
    executables,
  );
  const sshOption = executables?.ssh ? { ssh: executables.ssh } : {};
  const naming = await prepareProductReleaseVersion({
    repositoryRoot: config.projectRoot,
    branch: config.project.branch,
    expectedHead: headSha,
    unit: product.unit,
    ...(plan.kind !== 'no-op' &&
    (mode !== 'actions' || request.components || request.forceFull)
      ? { invocationComponents: plan.components }
      : {}),
    readPreparedComponents: mode === 'actions',
    requirePublished: mode === 'actions' || mode === 'dispatched',
    serving: productionKnown ? { known: true, sha: lineageAnchorSha } : { known: false },
    inspectSuperseded: (target) =>
      inspectSupersededProductVersion({
        config,
        mode,
        unitId: target.unitId,
        version: target.version,
        sha: target.sha,
        ...sshOption,
      }),
    requirePrepared: mode === 'actions' || mode === 'dispatched',
    admitNaming: async (sources) => {
      await assertNamingGateProven(config.projectRoot, sources);
      const [head] = sources;
      if (
        head === undefined ||
        plan.kind === 'no-op' ||
        mode === 'actions' ||
        mode === 'dispatched'
      )
        return;
      await assertTargetRuntime({ config, mode, sha: head, ...sshOption });
      if (config.project.buildSite !== 'producer')
        await assertTargetReleaseOrigin({ config, mode, sha: head, ...sshOption });
    },
  });
  if (naming.status === 'bumped' && naming.namedSource !== undefined)
    await carrySourceGateProof({
      stateRoot: operatorStateRoot({
        project: config.project,
        operatorStateRoot: config.operatorStateRoot,
      }),
      repositoryRoot: config.projectRoot,
      source: naming.namedSource,
      named: naming.sha,
      version: naming.version,
    }).catch((error: unknown) => {
      // tolerates: the name is published already, and without the record the gates only run again.
      console.error(
        `the green run of ${naming.namedSource?.slice(0, 12)} is not counted for ${naming.version}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  return PreparedProductReleaseSchema.parse({
    schema: 'prepared-product-release/v1',
    status: naming.status,
    unitId: product.unit.id,
    version: naming.version,
    tag: naming.tag,
    sha: naming.sha,
    components: naming.components ?? (mode === 'actions' ? [] : plan.components),
    ...(naming.status === 'bumped' && naming.carriedNotesFrom
      ? { carriedNotesFrom: naming.carriedNotesFrom }
      : {}),
  });
}

export async function runPrepareCandidateCli(
  config: ReleaseDeployConfig,
  args: string[],
) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: deploy prepare [--component <id> ... | --force-full] [--local] [--out <file>]\nNames and publishes the committed candidate once `devkit verify --gate .` proved its commit. Capture only after this command, using its sha.',
    );
    return;
  }
  const request = parsePlanRequest(args);
  const prepared = await prepareDeploymentCandidate(config, request);
  const text = `${canonicalJson(prepared)}\n`;
  if (request.out) await Bun.write(request.out, text);
  console.log(text.trimEnd());
}
