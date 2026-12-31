import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import { RuntimeManifestLifecycleTransitionSchema } from '../../contract/active-runtime-manifest.ts';
import { ProductionRuntimeManifestSchema } from '../../contract/runtime-manifest.ts';
import {
  type ActiveRuntimeManifestInventoryReadResult,
  ActiveRuntimeManifestInventoryReadResultSchema,
} from '../../read-only/active-runtime-manifest-inventory.ts';

const CompatibleInventoryBaseSchema = z.looseObject({
  status: z.string().min(1).max(100),
  schema: z.string().min(1).max(200).optional(),
});

const CompatibleDeploymentSchema = z.looseObject({
  activatedAt: UtcInstantSchema,
  manifestSha256: Sha256HexSchema,
  activationSet: z.unknown().optional(),
  rollbackReleaseSha: z.unknown().optional(),
  manifest: z.unknown(),
});

const CompatibleOkInventorySchema = CompatibleInventoryBaseSchema.extend({
  status: z.literal('ok'),
  schema: z.string().min(1).max(200),
  revisionSha256: Sha256HexSchema,
  sourceBytes: z.number().int().nonnegative(),
  deployments: z.array(CompatibleDeploymentSchema),
  transitions: z.array(z.unknown()),
});

const CompatibleManifestBaseSchema = z.looseObject({
  schema: z.string().min(1).max(200),
  releaseSha: GitShaSchema,
});

const KnownOwnerOutcomes = new Set([
  'corrupt-registry',
  'registry-changed',
  'missing-artifact',
  'invalid-artifact',
  'digest-mismatch',
  'oversized',
]);

export type CompatibleRuntimeManifestInventoryVerification =
  | { status: 'ok'; inventory: ActiveRuntimeManifestInventoryReadResult }
  | { status: 'owner-outcome'; outcome: string; raw: unknown }
  | { status: 'unknown-outcome'; outcome: string; raw: unknown }
  | {
      status: 'unsupported-version';
      scope: 'inventory' | 'manifest';
      version: string;
      digestsVerified: boolean;
    }
  | {
      status: 'unsupported-fields';
      scope: 'inventory' | 'manifest' | 'transition';
      paths: string[];
      digestsVerified: true;
    }
  | {
      status: 'invalid';
      scope: 'inventory' | 'manifest' | 'transition';
      path: string;
      issue: string;
    }
  | {
      status: 'digest-mismatch';
      scope: 'inventory' | 'manifest';
      expectedSha256: string;
      actualSha256: string;
      releaseSha?: string;
    };

function firstIssue(
  scope: 'inventory' | 'manifest' | 'transition',
  error: z.ZodError,
): CompatibleRuntimeManifestInventoryVerification {
  const issue = error.issues[0];
  return {
    status: 'invalid',
    scope,
    path: issue?.path.map(String).join('.') ?? '',
    issue: issue?.code ?? 'invalid',
  };
}

function unsupportedPaths(error: z.ZodError): string[] | null {
  const paths = error.issues.flatMap((issue) => {
    if (issue.code !== 'unrecognized_keys') return [];
    const parent = issue.path.map(String).join('.');
    return issue.keys.map((key) => (parent ? `${parent}.${key}` : key));
  });
  return paths.length === error.issues.length ? paths.sort() : null;
}

function parseInput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function unknownObjectKeys(
  value: Record<string, unknown>,
  known: ReadonlySet<string>,
  prefix = '',
): string[] {
  return Object.keys(value)
    .filter((key) => !known.has(key))
    .map((key) => (prefix ? `${prefix}.${key}` : key))
    .sort();
}

const InventoryKeys = new Set([
  'status',
  'schema',
  'revisionSha256',
  'sourceBytes',
  'deployments',
  'transitions',
]);
const DeploymentKeys = new Set([
  'activatedAt',
  'manifestSha256',
  'activationSet',
  'rollbackReleaseSha',
  'manifest',
]);

/**
 * Verify an already delivered inventory without filesystem or writer-side defaults.
 *
 * Digests are always computed over the received JSON values. Historical defaults
 * are applied only to the returned projection after both the inventory revision
 * and every embedded manifest have been verified.
 */
export function verifyCompatibleRuntimeManifestInventory(
  input: unknown,
): CompatibleRuntimeManifestInventoryVerification {
  const raw = parseInput(input);
  const base = CompatibleInventoryBaseSchema.safeParse(raw);
  if (!base.success) return firstIssue('inventory', base.error);
  if (base.data.status !== 'ok') {
    return {
      status: KnownOwnerOutcomes.has(base.data.status)
        ? 'owner-outcome'
        : 'unknown-outcome',
      outcome: base.data.status,
      raw,
    };
  }
  const received = CompatibleOkInventorySchema.safeParse(raw);
  if (!received.success) return firstIssue('inventory', received.error);

  const revisionValue = {
    schema: received.data.schema,
    deployments: received.data.deployments,
    transitions: received.data.transitions,
  };
  const actualRevisionSha256 = canonicalDigest(revisionValue);
  if (actualRevisionSha256 !== received.data.revisionSha256) {
    return {
      status: 'digest-mismatch',
      scope: 'inventory',
      expectedSha256: received.data.revisionSha256,
      actualSha256: actualRevisionSha256,
    };
  }

  for (const deployment of received.data.deployments) {
    const manifestBase = CompatibleManifestBaseSchema.safeParse(deployment.manifest);
    if (!manifestBase.success) return firstIssue('manifest', manifestBase.error);
    const actualManifestSha256 = canonicalDigest(deployment.manifest);
    if (actualManifestSha256 !== deployment.manifestSha256) {
      return {
        status: 'digest-mismatch',
        scope: 'manifest',
        releaseSha: manifestBase.data.releaseSha,
        expectedSha256: deployment.manifestSha256,
        actualSha256: actualManifestSha256,
      };
    }
  }

  if (received.data.schema !== 'active-runtime-manifest-inventory/v1') {
    return {
      status: 'unsupported-version',
      scope: 'inventory',
      version: received.data.schema,
      digestsVerified: true,
    };
  }

  const inventoryPaths = unknownObjectKeys(received.data, InventoryKeys);
  received.data.deployments.forEach((deployment, index) => {
    inventoryPaths.push(
      ...unknownObjectKeys(deployment, DeploymentKeys, `deployments.${index}`),
    );
  });
  if (inventoryPaths.length > 0) {
    return {
      status: 'unsupported-fields',
      scope: 'inventory',
      paths: inventoryPaths.sort(),
      digestsVerified: true,
    };
  }

  const deployments = [];
  for (const deployment of received.data.deployments) {
    const manifestBase = CompatibleManifestBaseSchema.parse(deployment.manifest);
    if (manifestBase.schema !== 'runtime-manifest/v1') {
      return {
        status: 'unsupported-version',
        scope: 'manifest',
        version: manifestBase.schema,
        digestsVerified: true,
      };
    }
    const rawManifest = z.looseObject({}).parse(deployment.manifest);
    const manifest = ProductionRuntimeManifestSchema.safeParse(
      rawManifest.routes === undefined ? { ...rawManifest, routes: [] } : rawManifest,
    );
    if (!manifest.success) {
      const paths = unsupportedPaths(manifest.error);
      return paths
        ? {
            status: 'unsupported-fields',
            scope: 'manifest',
            paths,
            digestsVerified: true,
          }
        : firstIssue('manifest', manifest.error);
    }
    deployments.push({
      activatedAt: deployment.activatedAt,
      manifestSha256: deployment.manifestSha256,
      activationSet: deployment.activationSet ?? null,
      rollbackReleaseSha: deployment.rollbackReleaseSha ?? null,
      manifest: manifest.data,
    });
  }

  const transitions = [];
  for (const transition of received.data.transitions) {
    const parsed = RuntimeManifestLifecycleTransitionSchema.safeParse(transition);
    if (!parsed.success) {
      const paths = unsupportedPaths(parsed.error);
      return paths
        ? {
            status: 'unsupported-fields',
            scope: 'transition',
            paths,
            digestsVerified: true,
          }
        : firstIssue('transition', parsed.error);
    }
    transitions.push(parsed.data);
  }

  const projected = ActiveRuntimeManifestInventoryReadResultSchema.safeParse({
    status: 'ok',
    schema: received.data.schema,
    revisionSha256: received.data.revisionSha256,
    sourceBytes: received.data.sourceBytes,
    deployments,
    transitions,
  });
  if (!projected.success) {
    const paths = unsupportedPaths(projected.error);
    return paths
      ? {
          status: 'unsupported-fields',
          scope: 'inventory',
          paths,
          digestsVerified: true,
        }
      : firstIssue('inventory', projected.error);
  }
  return { status: 'ok', inventory: projected.data };
}
