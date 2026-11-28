import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  ConsumerGateDeclarationSchema,
} from '../accountability/schemas.ts';
import { isMissing } from '../fs-presence.ts';
import { parseJsonOrNull } from '../json-text.ts';
import type { ReleaseOriginEvidence } from '../release-origin-contract.ts';
import { type ReleaseBinding, resolveReleaseBinding } from '../signed-release-record.ts';
import {
  followThroughCommands,
  followThroughUpdate,
  shellCommandRunner,
} from './follow-through.ts';
import { inspectGateAttestation } from './gate-attestation-state.ts';
import type { ConsumerInstallDeclaration } from './install.ts';
import { applyLockedConsumerUpdate } from './locked-transaction.ts';
import {
  type ConsumerUpdateOwnerContext,
  consumerUpdateOwnerDirectory,
} from './owner-state.ts';
import { withConsumerUpdateOwnerLease } from './owner-worker.ts';
import {
  type ConsumerUpdateAdoptionRequirement,
  ConsumerUpdateAdoptionRequirementSchema,
  type ConsumerUpdatePlan,
  type ConsumerUpdateResult,
  consumerUpdateResult,
  type StaleReference,
  writtenLockfiles,
} from './schemas.ts';

/**
 * Where a transaction stages, in the node's own consumer update state rather than in the consumer
 * tree; a rollback that could not finish leaves its recovery files here, named in its error.
 */
export function consumerUpdateStagingBase(
  context: ConsumerUpdateOwnerContext = {},
): string {
  return path.join(consumerUpdateOwnerDirectory(context), 'update-stages');
}

/** The owner worker enters the private transaction engine only after native admission under its held lock. */
export async function applyConsumerUpdateWithOwner(
  launchId: string,
  prepare: (input: {
    consumerRoot: string;
    suiteManifestPath: string;
    releaseOrigin: ReleaseOriginEvidence;
    binding: ReleaseBinding;
    install?: ConsumerInstallDeclaration;
    align?: boolean;
  }) => Promise<{
    plan: ConsumerUpdatePlan;
    staleReferences: StaleReference[];
    historicalReferences?: ConsumerUpdateResult['historicalReferences'];
    digestScan: ConsumerUpdateResult['digestScan'];
  }>,
  context: ConsumerUpdateOwnerContext = {},
) {
  return withConsumerUpdateOwnerLease(
    launchId,
    async ({ lease, target, assertFinal }) => {
      const { plan, staleReferences, historicalReferences, digestScan } = await prepare({
        consumerRoot: lease.launch.consumerRoot,
        suiteManifestPath: target.manifestPath,
        releaseOrigin: target.origin,
        binding: await resolveReleaseBinding({}, context.profileInput),
        ...(target.install ? { install: target.install } : {}),
        ...(target.align ? { align: true } : {}),
      });
      if (
        plan.consumerRoot !== lease.launch.consumerRoot ||
        plan.suiteManifest.source !== target.manifestPath ||
        plan.nextIdentity.version !== lease.launch.suite.version ||
        plan.nextIdentity.sourceSha !== lease.launch.suite.sourceSha ||
        plan.nextIdentity.suiteDigest !== lease.launch.suite.suiteDigest
      )
        throw new Error(
          'Consumer update locked preparation disagrees with admitted root and suite',
        );
      const applyPlan = async () => {
        await assertFinal();
        await applyLockedConsumerUpdate(
          plan,
          consumerUpdateStagingBase(context),
          lease.launch.workerExecutable,
        );
        return {
          ...consumerUpdateResult(
            plan,
            'applied',
            staleReferences,
            digestScan,
            await writtenLockfiles(plan),
            historicalReferences,
          ),
          gateAttestation: await inspectGateAttestation(plan.consumerRoot),
        };
      };
      const result =
        (await inspectConsumerUpdateAdoptionRequirement(plan.consumerRoot)) ??
        (await applyPlan());
      /*
       * What the suite change invalidated runs now, except the verification while a pin still
       * names the replaced suite: it would fail on the pin. The pins and that verification are
       * reported as the action left, and the receipt keeps the replaced suite so the next run
       * finds the same pins and verifies once they are gone. The policy and the quality evidence
       * do not depend on the pins and are current when the consumer comes back.
       */
      const commands =
        result.mode === 'applied'
          ? followThroughCommands({
              nextCommands: result.verification.nextCommands,
              staleReferences: result.staleReferences.length,
            })
          : [];
      const followThrough =
        commands.length > 0
          ? await followThroughUpdate({
              commands,
              cwd: plan.consumerRoot,
              progress: (line) => console.error(line),
              run: shellCommandRunner({ bunExecutable: lease.launch.workerExecutable }),
            })
          : null;
      return {
        result,
        tag: `v${target.suite.version}`,
        staging: target.staging,
        plan,
        followThrough,
      };
    },
    context,
  );
}

export async function inspectConsumerUpdateAdoptionRequirement(
  consumerRoot: string,
): Promise<ConsumerUpdateAdoptionRequirement | null> {
  const gatePath = path.join(consumerRoot, CONSUMER_GATE_DECLARATION_PATH);
  const bytes = await readFile(gatePath, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  });
  const requirement = (reason: ConsumerUpdateAdoptionRequirement['requirement']) =>
    ConsumerUpdateAdoptionRequirementSchema.parse({
      schemaVersion: 1,
      mode: 'adoption-required',
      requirement: reason,
      path: CONSUMER_GATE_DECLARATION_PATH,
      nextAction: {
        kind: 'define-consumer-gate-declaration',
        documentation: 'release/templates/consumer/README.md#consumer-gate-declaration',
      },
    });
  if (bytes === null) return requirement('missing-gate-declaration');
  return ConsumerGateDeclarationSchema.safeParse(parseJsonOrNull(bytes)).success
    ? null
    : requirement('invalid-gate-declaration');
}
