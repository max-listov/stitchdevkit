import path from 'node:path';
import { PASSPORT_FILE } from '../../quality/src/passport-schema.ts';
import { resolveConsumerGateDeclaration } from '../accountability/default-gate.ts';
import { CONSUMER_GATE_DECLARATION_PATH } from '../accountability/schemas.ts';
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
import { runConsumerMechanicalMigrations } from './mechanical-migrations.ts';
import type { ConsumerMechanicalMigration } from './mechanical-migrations-schema.ts';
import {
  diffQualityPluginSnapshot,
  snapshotQualityPluginDirectory,
} from './mechanical-plugins-migration.ts';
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
      const followThroughRunsPlugins =
        result.mode === 'applied' &&
        plan.qualityPluginsCommand !== null &&
        commands.includes(plan.qualityPluginsCommand);
      const appliedMigrations: ConsumerMechanicalMigration[] = [];
      if (result.mode === 'applied') {
        if (plan.passport?.applied || plan.vocabulary?.applied) {
          const reasons: string[] = [];
          if (plan.passport?.applied) {
            reasons.push(`removed retired ${plan.passport.removed}`);
          }
          if (plan.vocabulary?.applied) {
            reasons.push(`declared ${plan.vocabulary.declared}`);
          }
          appliedMigrations.push({
            id: 'align-passport',
            status: 'applied',
            files: [PASSPORT_FILE],
            detail: reasons.join('; '),
          });
        }
        appliedMigrations.push(
          ...(await runConsumerMechanicalMigrations({
            consumerRoot: plan.consumerRoot,
            mode: 'apply',
            includePassport: false,
            includeQualityPlugins: !followThroughRunsPlugins,
          })),
        );
      }
      const pluginSnapshotBefore = followThroughRunsPlugins
        ? await snapshotQualityPluginDirectory(plan.consumerRoot)
        : null;
      const followThrough =
        commands.length > 0
          ? await followThroughUpdate({
              commands,
              cwd: plan.consumerRoot,
              progress: (line) => console.error(line),
              run: shellCommandRunner({ bunExecutable: lease.launch.workerExecutable }),
            })
          : null;
      if (pluginSnapshotBefore !== null && followThrough?.status === 'completed') {
        const pluginMigration = await diffQualityPluginSnapshot(
          plan.consumerRoot,
          pluginSnapshotBefore,
        );
        if (pluginMigration !== null) appliedMigrations.push(pluginMigration);
      }
      const finalResult =
        result.mode === 'applied' ? { ...result, appliedMigrations } : result;
      return {
        result: finalResult,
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
  const resolved = await resolveConsumerGateDeclaration(consumerRoot);
  if (resolved.status === 'ok') return null;
  const requirement =
    resolved.status === 'missing-default-requirements'
      ? 'missing-gate-declaration'
      : 'invalid-gate-declaration';
  return ConsumerUpdateAdoptionRequirementSchema.parse({
    schemaVersion: 1,
    mode: 'adoption-required',
    requirement,
    path: CONSUMER_GATE_DECLARATION_PATH,
    nextAction: {
      kind: 'define-consumer-gate-declaration',
      documentation: 'release/templates/consumer/README.md#consumer-gate-declaration',
    },
  });
}
