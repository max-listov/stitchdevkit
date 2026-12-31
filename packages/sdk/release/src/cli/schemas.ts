import { SettingsCommandOutputSchema } from 'stitchkit/cli';
import { z } from 'zod';
import { BacklogClassificationSchema } from '../../../quality/src/backlog-classification.ts';
import { DevkitDocOutputSchema } from '../../../quality/src/doc-cli-schema.ts';
import { DevkitEvidenceOutputSchema } from '../../../quality/src/evidence-cli.ts';
import { MachineProjectsOutputSchema } from '../../../quality/src/project/machine-cli.ts';
import { DevkitTaskOutputSchema } from '../../../quality/src/task-answer.ts';
import {
  BatchLandManifestSchema,
  BatchLandReportSchema,
} from '../../../src/batch-land/contract.ts';
import { RunQueueAuditSchema } from '../../../src/doctor-run-queue.ts';
import { ConsumerDoctorResultSchema } from '../../../src/doctor-schema.ts';
import { DevkitPreviewOutputSchema } from '../../../src/package-preview-cli.ts';
import { DevkitPrismaGenerateOutputSchema } from '../../../src/prisma/generate.ts';
import { DevkitSqliteOutputSchema } from '../../../src/sqlite-cli.ts';
import { DevkitVendoredOutputSchema } from '../../../src/vendored-archives-cli.ts';
import { DevkitArtifactGateOutputSchema } from '../artifact-channel/gate-cli.ts';
import { ConsumerUpdateIssuerConfigureResultSchema } from '../consumer-update/authority-configure.ts';
import { DependencyStorePruneSchema } from '../consumer-update/dependency-store.ts';
import { GateDeclarationResultSchema } from '../consumer-update/gate-declaration.ts';
import { ConsumerUpdateRunResultSchema } from '../consumer-update/run-contract.ts';
import { InstallableReleaseOutputSchema } from '../installable-release/contract.ts';
import { LaunchDiffReportSchema } from '../launch-diff/contract.ts';
import {
  DevStandNextCachePlanSchema,
  DevStandNextCacheReceiptSchema,
} from '../node/dev-stands/next-cache-schema.ts';
import { ReleaseHostsSchema } from '../node/release-hosts.ts';
import { NodeRunDescribeResultSchema } from '../node/run-describe-cli.ts';
import { NodeRunRaiseResultSchema } from '../node/run-queue-cli.ts';
import { DevkitBriefStatusSchema } from '../node/update/brief-status.ts';
import { NodeUpdateSourceResultSchema } from '../node/update/configuration.ts';
import { NodeUpdateResultSchema } from '../node/update/contract.ts';
import { NodeSurfaceHoldSchema } from '../node/update/hold.ts';
import { NodeUpdateStatusSchema } from '../node/update/status.ts';
import { DevkitBindOutputSchema } from '../release/project-node-binding.ts';
import { ReleaseCommandResultSchema } from '../release/result-schema.ts';
import {
  NodeReleaseHistoryPageSchema,
  NodeReleaseSchema,
  ReleaseTransferResultSchema,
} from '../release-history/contract.ts';
import { NodeDeliveriesSchema } from '../run/delivery-contract.ts';
import { NodeMemoryPauseSnapshotSchema } from '../run/node-memory-pauses.ts';
import { NodeQueueSnapshotSchema } from '../run/node-queue.ts';
import { RunBatchesSchema } from '../run/run-batch.ts';
import {
  LocalCheckCachePlanSchema,
  LocalCheckCacheReceiptSchema,
} from '../runner/local-check-cache.ts';
import { DevkitCheckOutputSchema } from '../runner/runner-repository-commands.ts';
import { SiteOutputSchema } from '../site/contract.ts';
import { DevkitBackupOutputSchema } from '../work-backup/contract.ts';
import { DevkitEnvOutputSchema } from './env-contract.ts';
import { DevkitReleasesOutputSchema } from './releases.ts';
import { DevkitRollbackOutputSchema } from './rollback.ts';
import { DevkitSetupOutputSchema } from './setup-contract.ts';

export const DevkitDoctorOutputSchema = z.union([
  ConsumerDoctorResultSchema,
  BacklogClassificationSchema,
  RunQueueAuditSchema,
  ReleaseHostsSchema,
]);

export const DevkitVerifyOutputSchema = z.looseObject({
  version: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  gates: z.string().min(1).optional(),
});

export const DevkitQualityOutputSchema = z.looseObject({
  status: z.string().min(1).optional(),
  schema: z.string().min(1).optional(),
});

export const DevkitRunOutputSchema = z.looseObject({
  exitCode: z.number().int().nonnegative().optional(),
});

export const DevkitAppsInstallOutputSchema = z.looseObject({
  schema: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
});

export const DevkitAppsOutputSchema = z.looseObject({});

export const DevkitReleaseOutputSchema = z.union([
  ReleaseCommandResultSchema,
  DevkitReleasesOutputSchema,
  DevkitRollbackOutputSchema,
  DevkitEnvOutputSchema,
  DevkitSetupOutputSchema,
  DevkitBindOutputSchema,
  DevkitCheckOutputSchema,
  LaunchDiffReportSchema,
  z.looseObject({}),
]);

export const DevkitLandOutputSchema = z.union([
  BatchLandReportSchema,
  BatchLandManifestSchema,
  z.strictObject({
    out: z.string().min(1).optional(),
    manifest: BatchLandManifestSchema,
    unchanged: z.array(z.string()),
  }),
]);

export const DevkitDepsOutputSchema = z.looseObject({
  status: z.enum(['ok', 'outdated-remaining']),
  root: z.string().min(1),
  dryRun: z.boolean(),
  hasWorkspaces: z.boolean(),
  installRoots: z.array(z.string()),
  manifestsScanned: z.number().int().nonnegative(),
  manifestsUpdated: z.array(z.string()),
});

export const DevkitDevOutputSchema = z.looseObject({});

export const DevkitProcessOutputSchema = z.looseObject({});

export const DevkitExplainOutputSchema = z.looseObject({
  id: z.string().min(1),
  nodeFacts: z.looseObject({}),
});

export const DevkitResumeOutputSchema = z.strictObject({
  schema: z.literal('node-update-resume/v1'),
  released: z.boolean(),
});

export const DevkitRestoreOutputSchema = z.strictObject({
  status: z.enum(['current', 'restored', 'not-applicable']),
  archive: z.string().nullable(),
  version: z.string().nullable(),
  sha256: z.string().nullable(),
});

export const DevkitHostedArchiveOutputSchema = z.strictObject({
  status: z.enum(['published', 'current']),
  repository: z.string(),
  release: z.string(),
  asset: z.string(),
  version: z.string(),
  sha256: z.string(),
});

/**
 * Published JSON output schema registry for every `devkit <subcommand> --json` command.
 * Consumers and agents validate structured CLI output against these schemas.
 */
export const DevkitCliOutputSchemas = {
  doctor: DevkitDoctorOutputSchema,
  doc: DevkitDocOutputSchema,
  evidence: DevkitEvidenceOutputSchema,
  verify: DevkitVerifyOutputSchema,
  site: SiteOutputSchema,
  installable: InstallableReleaseOutputSchema,
  quality: DevkitQualityOutputSchema,
  update: NodeUpdateResultSchema,
  vendored: DevkitVendoredOutputSchema,
  preview: DevkitPreviewOutputSchema,
  projects: MachineProjectsOutputSchema,
  backup: DevkitBackupOutputSchema,
  task: DevkitTaskOutputSchema,
  delivery: NodeDeliveriesSchema,
  batch: RunBatchesSchema,
  run: DevkitRunOutputSchema,
  'apps-install': DevkitAppsInstallOutputSchema,
  apps: DevkitAppsOutputSchema,
  release: DevkitReleaseOutputSchema,
  'artifact-gate': DevkitArtifactGateOutputSchema,
  land: DevkitLandOutputSchema,
  deps: DevkitDepsOutputSchema,
  prisma: DevkitPrismaGenerateOutputSchema,
  sqlite: DevkitSqliteOutputSchema,
  dev: DevkitDevOutputSchema,
  process: DevkitProcessOutputSchema,
  releases: DevkitReleasesOutputSchema,
  rollback: DevkitRollbackOutputSchema,
  env: DevkitEnvOutputSchema,
  setup: DevkitSetupOutputSchema,
  status: z.union([NodeUpdateStatusSchema, DevkitBriefStatusSchema]),
  bind: DevkitBindOutputSchema,
  explain: DevkitExplainOutputSchema,
  check: DevkitCheckOutputSchema,
  deploy: ReleaseCommandResultSchema,
  'launch-diff': LaunchDiffReportSchema,
  queue: z.union([
    NodeQueueSnapshotSchema,
    NodeRunRaiseResultSchema,
    NodeRunDescribeResultSchema,
  ]),
  'release-history': z.union([
    NodeReleaseHistoryPageSchema,
    z.array(NodeReleaseSchema),
    ReleaseTransferResultSchema,
  ]),
  settings: SettingsCommandOutputSchema,
  source: NodeUpdateSourceResultSchema,
  hold: NodeSurfaceHoldSchema,
  resume: DevkitResumeOutputSchema,
  'stand-pauses': NodeMemoryPauseSnapshotSchema,
  'local-check-cache-plan': LocalCheckCachePlanSchema,
  'local-check-cache-apply': LocalCheckCacheReceiptSchema,
  'dev-stand-next-cache-plan': DevStandNextCachePlanSchema,
  'dev-stand-next-cache-apply': DevStandNextCacheReceiptSchema,
  'consumer-update': ConsumerUpdateRunResultSchema,
  'gate-declaration': GateDeclarationResultSchema,
  'dependency-store': DependencyStorePruneSchema,
  restore: DevkitRestoreOutputSchema,
  'hosted-archive': DevkitHostedArchiveOutputSchema,
  'consumer-update-issuer': ConsumerUpdateIssuerConfigureResultSchema,
} satisfies Record<string, z.ZodType>;

export type DevkitSubcommandName = keyof typeof DevkitCliOutputSchemas;

export const DEVKIT_SUBCOMMANDS: readonly DevkitSubcommandName[] = Object.freeze([
  'doctor',
  'doc',
  'evidence',
  'verify',
  'site',
  'installable',
  'quality',
  'update',
  'vendored',
  'preview',
  'projects',
  'backup',
  'task',
  'delivery',
  'batch',
  'run',
  'apps-install',
  'apps',
  'release',
  'artifact-gate',
  'land',
  'deps',
  'prisma',
  'sqlite',
  'dev',
  'process',
  'releases',
  'rollback',
  'env',
  'setup',
  'status',
  'bind',
  'explain',
  'check',
  'deploy',
  'launch-diff',
  'queue',
  'release-history',
  'settings',
  'source',
  'hold',
  'resume',
  'stand-pauses',
  'local-check-cache-plan',
  'local-check-cache-apply',
  'dev-stand-next-cache-plan',
  'dev-stand-next-cache-apply',
  'consumer-update',
  'gate-declaration',
  'dependency-store',
  'restore',
  'hosted-archive',
  'consumer-update-issuer',
]);
