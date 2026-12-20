import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CONSUMER_GATE_DECLARATION_PATH } from '../accountability/schemas.ts';
import { orNullWhenAbsent } from '../fs-presence.ts';
import { DevKitPackageNameSchema } from '../package-identity.ts';
import { ReleaseOriginEvidenceSchema } from '../release-origin-contract.ts';
import { GitShaSchema, Sha256HexSchema } from '../wire-primitives.ts';
import { ConsumerAlignmentSchema } from './alignment.ts';
import { GateAttestationStateSchema } from './gate-attestation-state.ts';
import {
  type ConsumerMechanicalMigration,
  ConsumerMechanicalMigrationSchema,
} from './mechanical-migrations-schema.ts';
import {
  ConsumerPassportMigrationSchema,
  ConsumerVocabularyDeclarationSchema,
} from './passport-migration-record.ts';

export const PackageSectionsSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

export const DependencySectionSchema = z.enum([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]);
export type DependencySection = z.infer<typeof DependencySectionSchema>;

/**
 * Sections a package manager installs into `node_modules` and DevKit rewrites or verifies as
 * pinned declarations. `peerDependencies` is a compatibility range promised to downstream
 * consumers: never rewritten to `file:./vendor/...` and never a section conflict alongside an
 * install section.
 */
export const INSTALL_DEPENDENCY_SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
];

const UpdateItemSchema = z.object({
  name: DevKitPackageNameSchema,
  packageFile: z.string().min(1),
  section: DependencySectionSchema,
  previousSpec: z.string().min(1).nullable(),
  nextSpec: z.string().startsWith('file:'),
  sourceArchive: z.string().min(1),
  expectedSha256: Sha256HexSchema,
  expectedSourceSha: GitShaSchema,
  expectedVersion: z.string().min(1),
  targetArchive: z.string().min(1),
});
export type UpdateItem = z.infer<typeof UpdateItemSchema>;

const SuiteManifestUpdateSchema = z.object({
  source: z.string().min(1),
  expectedSha256: Sha256HexSchema,
});

export const ConsumerUpdatePlanSchema = z.object({
  consumerRoot: z.string().min(1),
  receiptPath: z.string().min(1),
  version: z.string().min(1),
  previousIdentity: z.object({
    versions: z.array(z.string().min(1)),
    sourceShas: z.array(GitShaSchema),
  }),
  nextIdentity: z.object({
    version: z.string().min(1),
    sourceSha: GitShaSchema,
    suiteDigest: Sha256HexSchema,
  }),
  releaseOrigin: ReleaseOriginEvidenceSchema.nullable().default(null),
  verificationCommand: z.string().min(1),
  qualityPluginsCommand: z.string().min(1).nullable(),
  suiteManifest: SuiteManifestUpdateSchema,
  /** The signed origin record the new receipt carries, exactly as the origin wrote it. */
  release: z.record(z.string(), z.unknown()),
  /** The key the record was verified by; the same key verifies the installed result. */
  publicKeyPem: z.string().min(1),
  /** Files of the previous layout that this update deletes. */
  retiredFiles: z.array(z.string().min(1)),
  /** Where the project's manifests disagree with the suite's exact pins, and whether the update rewrote them. */
  alignment: ConsumerAlignmentSchema.default({
    schemaVersion: 1,
    applied: false,
    findings: [],
  }),
  /** A passport key the suite refuses and the update removes by itself, and whether it did. */
  passport: ConsumerPassportMigrationSchema.nullable().default(null),
  /** The vocabulary the suite requires the passport to declare, and whether the update declared it. */
  vocabulary: ConsumerVocabularyDeclarationSchema.nullable().default(null),
  /** Planned mechanical consumer migrations previewed during planning. */
  mechanicalMigrations: z.array(ConsumerMechanicalMigrationSchema).default([]),
  /** Digests of the previous release that a project may still pin, each with what replaces it. */
  previousPins: z.array(
    z.strictObject({ from: z.string().min(1), to: z.string().min(1).nullable() }),
  ),
  items: z.array(UpdateItemSchema).min(1),
  packageContents: z.record(z.string(), z.string()),
  receiptContent: z.string().min(1),
  installRoots: z.array(z.string().min(1)).min(1),
  /**
   * Directories whose name states a version that is not the one being written
   * into them.
   *
   * The suite is written where the receipt says it lives, and that is on
   * purpose: the consumer's package files point at those paths with `file:`
   * references, so relocating the bytes would break the tree that asked for
   * the update. But a directory named `.../0.81.3/` holding a 0.81.5 suite is
   * a name that reads as a fact and lies, and this is the one process that can
   * see the disagreement while it happens. A consumer lost a cycle to it:
   * `0.62.38/` held 0.81.2, they believed the directory, went to fix the wrong
   * file and met an ENOENT that named none of this. It is reported, never
   * repaired — the move belongs to whoever wrote the reference.
   */
  preconditions: z.record(z.string(), Sha256HexSchema.nullable()),
});
export type ConsumerUpdatePlan = z.infer<typeof ConsumerUpdatePlanSchema>;

const StaleReferenceSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive(),
  name: z.string().min(1),
  /*
   * `name` disappears with the artifact it names; `digest` keeps a correct file
   * name and a value that no longer matches. The operator edits them in
   * different places, so the report says which one it found.
   */
  kind: z.enum(['name', 'digest']),
  /** For a digest: the value the installed suite has in its place, from the manifest the update verified. */
  replacement: z.string().min(1).optional(),
});
export type StaleReference = z.infer<typeof StaleReferenceSchema>;

/** An observed old identity is evidence, rather than a replacement instruction. */
const HistoricalReferenceSchema = StaleReferenceSchema.omit({
  replacement: true,
}).extend({
  purpose: z.enum(['completed-task', 'research', 'evidence', 'declared-history']),
  reason: z.string().min(1),
});
export type HistoricalReference = z.infer<typeof HistoricalReferenceSchema>;

export const ConsumerUpdateResultSchema = z.object({
  schemaVersion: z.literal(3),
  mode: z.enum(['dry-run', 'applied']),
  previous: ConsumerUpdatePlanSchema.shape.previousIdentity,
  next: ConsumerUpdatePlanSchema.shape.nextIdentity,
  changed: z.object({
    packageFiles: z.array(z.string()),
    lockfiles: z.array(z.string()),
    artifacts: z.array(z.string()),
    receipt: z.string(),
  }),
  verification: z.object({
    invalidated: z.literal(true),
    reason: z.literal('managed package artifacts and suite identity changed'),
    nextCommands: z.array(z.string().min(1)).min(1),
  }),
  /*
   * Consumer-owned pins this update makes stale. Advisory on purpose: the
   * updater does not edit consumer source, and a name or digest in prose is not
   * a defect.
   */
  staleReferences: z.array(StaleReferenceSchema),
  historicalReferences: z.array(HistoricalReferenceSchema),
  /**
   * Whether the consumer's gate attestation is of the current schema when the result was made.
   * Absent from a result made without reading the consumer's tree.
   */
  gateAttestation: GateAttestationStateSchema.optional(),
  /*
   * Digests can only be searched for while the suite being replaced is still on
   * disk. Re-running an already applied update leaves nothing to read them
   * from, and an empty result would then be indistinguishable from a consumer
   * that pins no digests — so the scan says whether it ran.
   */
  /** `performed-from-receipt`: the replaced suite's files are gone, and its pins were read from the receipt. */
  digestScan: z.enum(['performed', 'skipped-no-prior-suite']),
  alignment: ConsumerAlignmentSchema.default({
    schemaVersion: 1,
    applied: false,
    findings: [],
  }),
  /** Absent from a result whose passport the suite reads as written. */
  passport: ConsumerPassportMigrationSchema.optional(),
  /** Absent from a result whose passport owes the suite no vocabulary. */
  vocabulary: ConsumerVocabularyDeclarationSchema.optional(),
  /** Mechanical consumer migrations planned (dry-run), applied, or warned during the update. */
  appliedMigrations: z.array(ConsumerMechanicalMigrationSchema).default([]),
});
export type ConsumerUpdateResult = z.infer<typeof ConsumerUpdateResultSchema>;

export const ConsumerUpdateAdoptionRequirementSchema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.literal('adoption-required'),
  requirement: z.enum(['missing-gate-declaration', 'invalid-gate-declaration']),
  path: z.literal(CONSUMER_GATE_DECLARATION_PATH),
  nextAction: z.strictObject({
    kind: z.literal('define-consumer-gate-declaration'),
    documentation: z.literal(
      'release/templates/consumer/README.md#consumer-gate-declaration',
    ),
  }),
});
export type ConsumerUpdateAdoptionRequirement = z.infer<
  typeof ConsumerUpdateAdoptionRequirementSchema
>;

export const ConsumerUpdateApplyOutcomeSchema = z.union([
  ConsumerUpdateResultSchema,
  ConsumerUpdateAdoptionRequirementSchema,
]);
export type ConsumerUpdateApplyOutcome = z.infer<typeof ConsumerUpdateApplyOutcomeSchema>;

function relativeResultPath(root: string, file: string): string {
  return path.relative(root, file).replaceAll('\\', '/') || '.';
}

/**
 * The lockfiles this update touches, counted as files rather than as intentions.
 *
 * It used to be one per install root, which is what the plan knows and not what
 * the tree holds: a Bun workspace keeps a single lockfile at its root, so an
 * update of two packages reported `2 lockfile(s)` while the second never
 * appeared anywhere. A reader who goes looking for it finds nothing and has no
 * way to tell a miscount from a file the update failed to write.
 *
 * Existence is the test, so the answer differs by mode and honestly: after an
 * apply it is what was written, and in a dry run it is what is there now and
 * would be rewritten.
 */
export async function writtenLockfiles(plan: {
  installRoots: readonly string[];
}): Promise<string[]> {
  const candidates = plan.installRoots.map((root) => path.join(root, 'bun.lock'));
  const present = await Promise.all(
    candidates.map(async (file) =>
      (await orNullWhenAbsent(() => stat(file))) ? file : null,
    ),
  );
  return present.filter((file): file is string => file !== null);
}

export function consumerUpdateResult(
  plan: ConsumerUpdatePlan,
  mode: ConsumerUpdateResult['mode'],
  staleReferences: readonly StaleReference[] = [],
  digestScan: ConsumerUpdateResult['digestScan'] = 'skipped-no-prior-suite',
  lockfiles: readonly string[] = plan.installRoots.map((root) =>
    path.join(root, 'bun.lock'),
  ),
  historicalReferences: readonly HistoricalReference[] = [],
  appliedMigrations: readonly ConsumerMechanicalMigration[] = plan.mechanicalMigrations,
): ConsumerUpdateResult {
  return ConsumerUpdateResultSchema.parse({
    schemaVersion: 3,
    mode,
    staleReferences,
    historicalReferences,
    digestScan,
    alignment: plan.alignment,
    ...(plan.passport ? { passport: plan.passport } : {}),
    ...(plan.vocabulary ? { vocabulary: plan.vocabulary } : {}),
    appliedMigrations,
    previous: plan.previousIdentity,
    next: plan.nextIdentity,
    changed: {
      packageFiles: Object.keys(plan.packageContents).map((file) =>
        relativeResultPath(plan.consumerRoot, file),
      ),
      lockfiles: lockfiles.map((file) => relativeResultPath(plan.consumerRoot, file)),
      artifacts: [...new Set(plan.items.map((item) => item.targetArchive))].map((file) =>
        relativeResultPath(plan.consumerRoot, file),
      ),
      receipt: relativeResultPath(plan.consumerRoot, plan.receiptPath),
    },
    verification: {
      invalidated: true,
      reason: 'managed package artifacts and suite identity changed',
      /*
       * In the order the consequences fall out of a suite change. The rules
       * this suite parametrises by the project's boundaries are materialised
       * into it by a command of its own, so they move first; the verification
       * grades the result.
       *
       * A list printed to be executed without thinking has to be complete: one
       * that was missing its first line went green over the previous suite's
       * rules, and a consumer got the new version and the old behaviour.
       */
      nextCommands: [
        ...(plan.qualityPluginsCommand ? [plan.qualityPluginsCommand] : []),
        plan.verificationCommand,
      ],
    },
  });
}
