import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  ProjectIdSchema,
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import {
  DeploymentRepositoryKeySchema,
  ProductionRuntimeManifestSchema,
  RuntimeResourceBudgetSchema,
  SystemdServiceUnitSchema,
} from '../contract/runtime-manifest.ts';
import { deploymentRootRegistryFile } from '../deployment/root-registry-file.ts';
import { readDeploymentRootRegistry } from '../deployment/roots.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import { parseNodeRuntimeExecutablePath } from './node-runtime-store.ts';

export const NodeRuntimeHolderSchema = z.strictObject({
  deployment: z.string().min(1),
  runtimeRoot: AbsolutePathSchema,
  releaseSha: z.string().min(1),
  processes: z.array(z.string().min(1)),
});
type NodeRuntimeHolder = z.infer<typeof NodeRuntimeHolderSchema>;

const LooseMetadataRuntimeGenerationsSchema = z.object({
  runtimeGenerations: z
    .record(
      z.string(),
      z.object({
        boot: z.object({
          interpreter: z.string().optional(),
          launcherSha256: Sha256HexSchema.optional(),
        }),
      }),
    )
    .optional(),
});

const HistoricalLauncherCarrierSchema = z.object({
  launcher: AbsolutePathSchema.optional(),
  launcherSha256: Sha256HexSchema.optional(),
});

const HistoricalTargetOperatorSchema = z.object({
  app: ProjectIdSchema.optional(),
  process: z.string().min(1).optional(),
  boot: HistoricalLauncherCarrierSchema.optional(),
  schedule: HistoricalLauncherCarrierSchema.optional(),
});

const HistoricalTargetCommonFields = {
  id: z.string().regex(/^[a-z0-9-]+$/),
  lifecycle: z.enum(['continuous', 'scheduled', 'one-shot']),
  criticality: z.enum(['critical', 'non-critical']),
  probes: z.array(z.string().min(1)).default([]),
  checks: z.unknown().optional(),
};

const HistoricalSystemdHolderTargetSchema = z.strictObject({
  ...HistoricalTargetCommonFields,
  resourceBudget: RuntimeResourceBudgetSchema,
  kind: z.literal('systemd'),
  unit: SystemdServiceUnitSchema,
  operator: HistoricalTargetOperatorSchema.optional(),
});

const HistoricalDockerHolderTargetSchema = z.strictObject({
  ...HistoricalTargetCommonFields,
  resourceBudget: RuntimeResourceBudgetSchema,
  kind: z.literal('docker'),
  containerName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]+$/),
});

const HistoricalStaticHolderTargetSchema = z.strictObject({
  ...HistoricalTargetCommonFields,
  kind: z.literal('static'),
  serving: z.record(z.string(), z.unknown()),
});

/*
 * Retired process-named supervisor targets sealed by earlier releases keep an explicit
 * `processName` (distinguishing them from arbitrary unknown kinds) and remain scannable for
 * any `operator.boot` / `operator.schedule` launcher reference before runtime GC runs.
 */
const HistoricalProcessNamedHolderTargetSchema = z.strictObject({
  ...HistoricalTargetCommonFields,
  resourceBudget: RuntimeResourceBudgetSchema,
  kind: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .refine((value) => value !== 'systemd' && value !== 'docker' && value !== 'static', {
      message: 'retired process-named target kind cannot collide with active kinds',
    }),
  processName: z.string().min(1),
  operator: HistoricalTargetOperatorSchema.optional(),
});

const HistoricalRetainedHolderTargetSchema = z.union([
  HistoricalSystemdHolderTargetSchema,
  HistoricalDockerHolderTargetSchema,
  HistoricalStaticHolderTargetSchema,
  HistoricalProcessNamedHolderTargetSchema,
]);

type HistoricalRetainedHolderTarget = z.infer<
  typeof HistoricalRetainedHolderTargetSchema
>;

/*
 * Fallback holder reader for retained `runtime-manifest/v1` files sealed by earlier DevKit
 * versions (prior journal namespace formats, retired process-named targets, or earlier
 * passport shapes). Top-level fields, target structure, and launcher/digest types stay
 * strictly validated so corrupt manifests still fail closed and block runtime GC.
 */
const HistoricalRetainedRuntimeManifestForHoldersSchema = z.strictObject({
  schema: z.literal('runtime-manifest/v1'),
  productRelease: z.record(z.string(), z.unknown()).optional(),
  identity: ReleaseObservationIdentitySchema,
  repositoryId: DeploymentRepositoryKeySchema.optional(),
  releaseSha: GitShaSchema,
  rollbackIdentity: z
    .strictObject({
      releaseSha: GitShaSchema,
    })
    .nullable(),
  policy: z.strictObject({
    mode: z.literal('production'),
    dev: z.literal(false),
    watch: z.literal(false),
    hmr: z.literal(false),
    build: z.literal(false),
    typecheck: z.literal(false),
  }),
  targets: z.array(HistoricalRetainedHolderTargetSchema).min(1),
  routes: z.array(z.record(z.string(), z.unknown())).default([]),
  notApplicable: z.record(z.string(), z.unknown()).optional(),
  managedApplicationRuntime: z.record(z.string(), z.unknown()).optional(),
});

export interface NodeRuntimeHolderBucket {
  holdersByKey: Map<
    string,
    {
      deployment: string;
      runtimeRoot: string;
      releaseSha: string;
      processes: Set<string>;
    }
  >;
  expectedDigests: Set<string>;
}

interface NodeRuntimeHolderScan {
  byRuntimeId: Map<string, NodeRuntimeHolderBucket>;
  unreadableHolders: Array<{ path: string; reason: string }>;
  unsettledCandidates: string[];
}

function deploymentLabel(identity: ReleaseObservationIdentity): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordReference(
  scan: NodeRuntimeHolderScan,
  runtimesDirs: readonly string[],
  input: {
    launcher: string | undefined;
    launcherSha256: string | undefined;
    deployment: string;
    runtimeRoot: string;
    releaseSha: string;
    processName: string;
  },
): void {
  if (!input.launcher) return;
  const parsed = parseNodeRuntimeExecutablePath(input.launcher, runtimesDirs);
  if (!parsed) return;
  let bucket = scan.byRuntimeId.get(parsed.id);
  if (!bucket) {
    bucket = { holdersByKey: new Map(), expectedDigests: new Set() };
    scan.byRuntimeId.set(parsed.id, bucket);
  }
  const key = `${input.deployment}\0${input.runtimeRoot}\0${input.releaseSha}`;
  let holder = bucket.holdersByKey.get(key);
  if (!holder) {
    holder = {
      deployment: input.deployment,
      runtimeRoot: input.runtimeRoot,
      releaseSha: input.releaseSha,
      processes: new Set(),
    };
    bucket.holdersByKey.set(key, holder);
  }
  holder.processes.add(input.processName);
  if (input.launcherSha256) bucket.expectedDigests.add(input.launcherSha256);
}

export function finalizeNodeRuntimeHolders(
  bucket: NodeRuntimeHolderBucket | undefined,
): NodeRuntimeHolder[] {
  if (!bucket) return [];
  return [...bucket.holdersByKey.values()]
    .map((holder) => ({
      deployment: holder.deployment,
      runtimeRoot: holder.runtimeRoot,
      releaseSha: holder.releaseSha,
      processes: [...holder.processes].sort(),
    }))
    .sort(
      (left, right) =>
        left.deployment.localeCompare(right.deployment) ||
        left.runtimeRoot.localeCompare(right.runtimeRoot) ||
        left.releaseSha.localeCompare(right.releaseSha),
    );
}

function scanManifestTargets(
  scan: NodeRuntimeHolderScan,
  runtimesDirs: readonly string[],
  input: {
    targets: ReadonlyArray<
      z.infer<typeof ProductionRuntimeManifestSchema>['targets'][number]
    >;
    deployment: string;
    runtimeRoot: string;
    releaseSha: string;
  },
): void {
  for (const target of input.targets) {
    if (target.kind !== 'systemd') continue;
    const processName = target.operator?.process ?? target.id;
    recordReference(scan, runtimesDirs, {
      launcher: target.operator?.boot?.launcher,
      launcherSha256: target.operator?.boot?.launcherSha256,
      deployment: input.deployment,
      runtimeRoot: input.runtimeRoot,
      releaseSha: input.releaseSha,
      processName,
    });
    recordReference(scan, runtimesDirs, {
      launcher: target.operator?.schedule?.launcher,
      launcherSha256: target.operator?.schedule?.launcherSha256,
      deployment: input.deployment,
      runtimeRoot: input.runtimeRoot,
      releaseSha: input.releaseSha,
      processName,
    });
  }
}

function scanHistoricalManifestTargets(
  scan: NodeRuntimeHolderScan,
  runtimesDirs: readonly string[],
  input: {
    targets: ReadonlyArray<HistoricalRetainedHolderTarget>;
    deployment: string;
    runtimeRoot: string;
    releaseSha: string;
  },
): void {
  for (const target of input.targets) {
    if (!('unit' in target) && !('processName' in target)) continue;
    const processName =
      'processName' in target
        ? (target.operator?.process ?? target.processName)
        : (target.operator?.process ?? target.id);
    recordReference(scan, runtimesDirs, {
      launcher: target.operator?.boot?.launcher,
      launcherSha256: target.operator?.boot?.launcherSha256,
      deployment: input.deployment,
      runtimeRoot: input.runtimeRoot,
      releaseSha: input.releaseSha,
      processName,
    });
    recordReference(scan, runtimesDirs, {
      launcher: target.operator?.schedule?.launcher,
      launcherSha256: target.operator?.schedule?.launcherSha256,
      deployment: input.deployment,
      runtimeRoot: input.runtimeRoot,
      releaseSha: input.releaseSha,
      processName,
    });
  }
}

async function scanReleaseDirectory(
  scan: NodeRuntimeHolderScan,
  runtimesDirs: readonly string[],
  input: {
    deployment: string;
    runtimeRoot: string;
    releaseSha: string;
    releaseDir: string;
  },
): Promise<void> {
  const metadataFile = path.join(input.releaseDir, '.release.json');
  const manifestFile = path.join(input.releaseDir, '.release', 'runtime-manifest.json');
  const [metadataPresence, manifestPresence] = await Promise.all([
    presenceOf(() => readFile(metadataFile, 'utf8')),
    presenceOf(() => readFile(manifestFile, 'utf8')),
  ]);
  if (metadataPresence.status === 'unavailable') {
    scan.unreadableHolders.push({
      path: metadataFile,
      reason: errorMessage(metadataPresence.cause),
    });
  } else if (metadataPresence.status === 'ok') {
    try {
      const parsed = LooseMetadataRuntimeGenerationsSchema.parse(
        JSON.parse(metadataPresence.value),
      );
      for (const [processName, generation] of Object.entries(
        parsed.runtimeGenerations ?? {},
      )) {
        recordReference(scan, runtimesDirs, {
          launcher: generation.boot.interpreter,
          launcherSha256: generation.boot.launcherSha256,
          deployment: input.deployment,
          runtimeRoot: input.runtimeRoot,
          releaseSha: input.releaseSha,
          processName,
        });
      }
    } catch (error) {
      scan.unreadableHolders.push({ path: metadataFile, reason: errorMessage(error) });
    }
  }
  if (manifestPresence.status === 'unavailable') {
    scan.unreadableHolders.push({
      path: manifestFile,
      reason: errorMessage(manifestPresence.cause),
    });
  } else if (manifestPresence.status === 'ok') {
    try {
      const raw: unknown = JSON.parse(manifestPresence.value);
      const parsed = ProductionRuntimeManifestSchema.safeParse(raw);
      if (parsed.success) {
        scanManifestTargets(scan, runtimesDirs, {
          targets: parsed.data.targets,
          deployment: input.deployment,
          runtimeRoot: input.runtimeRoot,
          releaseSha: input.releaseSha,
        });
      } else {
        const historical =
          HistoricalRetainedRuntimeManifestForHoldersSchema.safeParse(raw);
        if (!historical.success) throw parsed.error;
        scanHistoricalManifestTargets(scan, runtimesDirs, {
          targets: historical.data.targets,
          deployment: input.deployment,
          runtimeRoot: input.runtimeRoot,
          releaseSha: input.releaseSha,
        });
      }
    } catch (error) {
      scan.unreadableHolders.push({ path: manifestFile, reason: errorMessage(error) });
    }
  }
  if (metadataPresence.status === 'absent' && manifestPresence.status === 'absent') {
    scan.unsettledCandidates.push(input.releaseDir);
  }
}

/**
 * Collects every node runtime reference held by any deployment registered in the node's
 * catalog, deployment-roots registry, or caller-supplied extra runtime roots.
 */
export async function scanNodeRuntimeHolders(
  stateRoot: string,
  runtimesDirs: readonly string[],
  extraRuntimeRoots: readonly string[],
): Promise<NodeRuntimeHolderScan> {
  const scan: NodeRuntimeHolderScan = {
    byRuntimeId: new Map(),
    unreadableHolders: [],
    unsettledCandidates: [],
  };
  const roots = new Map<string, string>();

  const catalogFile = path.join(stateRoot, 'catalog.json');
  try {
    const catalog = await readHostAppsCatalog(catalogFile);
    for (const deployment of catalog.deployments) {
      const label = deploymentLabel(deployment.identity);
      const resolvedRoot = path.resolve(deployment.runtimeRoot);
      roots.set(resolvedRoot, label);
      scanManifestTargets(scan, runtimesDirs, {
        targets: deployment.targets,
        deployment: label,
        runtimeRoot: resolvedRoot,
        releaseSha: deployment.releaseSha ?? 'active',
      });
      for (const release of deployment.releases) {
        scanManifestTargets(scan, runtimesDirs, {
          targets: release.targets,
          deployment: label,
          runtimeRoot: resolvedRoot,
          releaseSha: release.releaseSha,
        });
      }
    }
  } catch (error) {
    scan.unreadableHolders.push({ path: catalogFile, reason: errorMessage(error) });
  }

  const registryFile = deploymentRootRegistryFile(stateRoot);
  try {
    const registry = await readDeploymentRootRegistry(stateRoot);
    for (const entry of registry.deployments) {
      const resolvedRoot = path.resolve(entry.runtimeRoot);
      if (!roots.has(resolvedRoot))
        roots.set(resolvedRoot, deploymentLabel(entry.identity));
    }
  } catch (error) {
    scan.unreadableHolders.push({ path: registryFile, reason: errorMessage(error) });
  }

  for (const extra of extraRuntimeRoots) {
    const resolvedRoot = path.resolve(extra);
    if (!roots.has(resolvedRoot)) roots.set(resolvedRoot, path.basename(resolvedRoot));
  }

  for (const [runtimeRoot, deployment] of [...roots.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const releasesDir = path.join(runtimeRoot, 'releases');
    const listing = await presenceOf(() => readdir(releasesDir, { withFileTypes: true }));
    if (listing.status === 'absent') continue;
    if (listing.status === 'unavailable') {
      scan.unreadableHolders.push({
        path: releasesDir,
        reason: errorMessage(listing.cause),
      });
      continue;
    }
    for (const entry of listing.value) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!GitShaSchema.safeParse(entry.name).success) continue;
      await scanReleaseDirectory(scan, runtimesDirs, {
        deployment,
        runtimeRoot,
        releaseSha: entry.name,
        releaseDir: path.join(releasesDir, entry.name),
      });
    }
  }

  return scan;
}
