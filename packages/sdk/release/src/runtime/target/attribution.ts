import path from 'node:path';
import { canonicalDigest } from '../../../../src/index.ts';
import {
  type RuntimeAttribution,
  RuntimeAttributionSchema,
  type RuntimePlatformOwner,
  type RuntimeThirdParty,
} from '../../contract/runtime-attribution.ts';
import type { RuntimeDefinition, RuntimeTarget } from '../../contract/runtime-owner.ts';
import type { HostAppsCatalog } from '../../host-apps/contract.ts';
import {
  type NodeThirdPartyDeclaration,
  thirdPartyDeclarationAttribution,
} from '../driver/third-party.ts';
import { runtimeTargetIdentity } from './plan.ts';
import {
  type DeclaredUnitSighting,
  type NodeUnitDeclaration,
  unitDeclarationClaims,
} from './unit-declarations.ts';

export function resolveRuntimeAttribution(
  claims: readonly RuntimeAttribution[],
): RuntimeAttribution {
  const products = new Map(
    claims.flatMap((claim) =>
      claim.product ? [[canonicalDigest(claim.product), claim.product]] : [],
    ),
  );
  const conflicts =
    claims.some((claim) => claim.status === 'conflict') || products.size > 1;
  const provenance = [
    ...new Map(
      claims
        .flatMap((claim) => claim.provenance)
        .map((item) => [canonicalDigest(item), item]),
    ).values(),
  ];
  return RuntimeAttributionSchema.parse({
    status: conflicts ? 'conflict' : products.size === 1 ? 'declared' : 'unknown',
    product: conflicts ? null : ([...products.values()][0] ?? null),
    provenance,
    ...(claims.some((claim) => claim.checks !== undefined)
      ? {
          checks: [
            ...new Map(
              claims
                .filter((claim) => claim.product !== null || claim.status === 'conflict')
                .flatMap((claim) => claim.checks ?? [])
                .map((check) => [canonicalDigest(check), check]),
            ).values(),
          ],
        }
      : {}),
  });
}

function catalogClaim(
  catalog: HostAppsCatalog,
  deployment: HostAppsCatalog['deployments'][number],
  target: HostAppsCatalog['deployments'][number]['targets'][number],
): RuntimeAttribution {
  return {
    ...(target.checks ? { checks: target.checks } : {}),
    status: deployment.repositoryId ? 'declared' : 'unknown',
    product: deployment.repositoryId
      ? {
          repositoryId: deployment.repositoryId,
          identity: deployment.identity,
          role: target.id,
          releaseSha: deployment.releaseSha ?? null,
        }
      : null,
    provenance: [
      {
        source: 'deployment-catalog',
        identity: `${deployment.identity.projectId}/${deployment.identity.deploymentId}/${deployment.identity.environment}/${target.id}`,
        revision: catalog.revision,
      },
    ],
  };
}

/** True only for a directory strictly inside `root`; `/srv/app-other` is not inside `/srv/app`. */
function inside(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return (
    relative !== '' &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== '..' &&
    !path.isAbsolute(relative)
  );
}

/** Exact target coordinates only. Product attribution does not grant control. */
export function attributeRuntimeTarget(input: {
  target: RuntimeTarget;
  definitions: readonly RuntimeDefinition[];
  catalog: HostAppsCatalog;
  /**
   * What the manager itself reported about the sighting: its name, working
   * directory, compose metadata, transient unit evidence, and OS/vendor facts.
   */
  sighting?: DeclaredUnitSighting & {
    /** What the OS package manager or system volume says about the unit's definition. */
    platform?: RuntimePlatformOwner | undefined;
    /** Whose software the manager's own evidence shows it to be, when not this fleet's. */
    thirdParty?: RuntimeThirdParty | undefined;
  };
  /** What product installers on this node declared about their own units. */
  unitDeclarations?: readonly NodeUnitDeclaration[];
  /** What the node's operators declared as somebody else's software. */
  thirdPartyDeclarations?: readonly NodeThirdPartyDeclaration[];
}): RuntimeAttribution {
  const key = runtimeTargetIdentity(input.target);
  const claims: RuntimeAttribution[] = [];
  for (const definition of input.definitions) {
    for (const action of definition.actions) {
      if (runtimeTargetIdentity(action.target) !== key) continue;
      claims.push({
        ...(action.project?.checks ? { checks: action.project.checks } : {}),
        status:
          action.project?.repository && action.project.identity ? 'declared' : 'unknown',
        product:
          action.project?.repository && action.project.identity
            ? {
                repositoryId: action.project.repository,
                identity: action.project.identity,
                role: action.role,
                releaseSha: action.project.releaseSha ?? null,
              }
            : null,
        provenance: [
          {
            source: 'runtime-definition',
            identity: `${definition.id}/${action.id}`,
            revision: definition.revision,
          },
        ],
      });
    }
  }
  // A catalog unit has system scope. A container alias does not identify a manager instance.
  if (input.target.kind === 'systemd' && input.target.domain === 'system') {
    const unit = input.target.unit;
    for (const deployment of input.catalog.deployments) {
      for (const target of deployment.targets) {
        if (target.kind !== 'systemd' || target.unit !== unit) continue;
        claims.push(catalogClaim(input.catalog, deployment, target));
      }
    }
  }
  // A catalog PM2 process: its declared name, running inside that deployment's root.
  const workingDirectory = input.sighting?.workingDirectory;
  if (input.target.kind === 'pm2' && input.sighting && workingDirectory) {
    for (const deployment of input.catalog.deployments) {
      if (!inside(deployment.runtimeRoot, workingDirectory)) continue;
      for (const target of deployment.targets) {
        if (target.kind !== 'pm2' || target.processName !== input.sighting.identity)
          continue;
        claims.push(catalogClaim(input.catalog, deployment, target));
      }
    }
  }
  claims.push(
    ...unitDeclarationClaims(input.unitDeclarations ?? [], input.target, input.sighting),
  );
  /*
   * Everything below answers only when no product claimed the target: a product
   * that declared a unit stays that product's wherever its files lie, and a
   * catalog row without a repository is still a claim. Then the operator's own
   * statement, then evidence of somebody else's software, then the platform —
   * a statement outranks a reading, and a vendor's agent is not the OS.
   */
  if (claims.length > 0) return resolveRuntimeAttribution(claims);
  const declaredThirdParty = thirdPartyDeclarationAttribution(
    input.thirdPartyDeclarations ?? [],
    input.target,
    input.sighting,
  );
  if (declaredThirdParty) return declaredThirdParty;
  const thirdParty = input.sighting?.thirdParty;
  if (thirdParty)
    return RuntimeAttributionSchema.parse({
      status: 'third-party',
      product: null,
      thirdParty,
      provenance: [],
    });
  const platform = input.sighting?.platform;
  if (platform)
    return RuntimeAttributionSchema.parse({
      status: 'platform',
      product: null,
      platform,
      provenance: [],
    });
  return resolveRuntimeAttribution(claims);
}
