import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import {
  type DeploymentRouteLoggingPolicy,
  type DeploymentRouteLogInventory,
  DeploymentRouteLogInventorySchema,
  type DeploymentRouteLogSource,
  type NodeRouteLoggingOwnership,
  NodeRouteLoggingOwnershipSchema,
} from '../../contract/route-logging.ts';
import { effectiveNginxServers } from '../nginx/nginx-effective-logging.ts';
import { nginxDescendants, parseEffectiveNginxConfig } from '../nginx/nginx-grammar.ts';

function digest(value: string): string {
  return sha256Hex(value);
}

/** Shared scanner history has one node writer contract across every deployment. */
export function routeLogGenerationConfigDigest(input: {
  source: DeploymentRouteLogSource;
  inventory: Pick<DeploymentRouteLogInventory, 'writerConfigSha256'>;
  ownership: NodeRouteLoggingOwnership;
}): string {
  return input.source.scope === 'shared-security'
    ? digest(
        canonicalJson({
          source: input.source,
          securitySnippetSha256: input.ownership.securitySnippetSha256,
        }),
      )
    : input.inventory.writerConfigSha256;
}

/** The single node-owned shared scanner log source for `ownership`. */
export function sharedSecurityRouteLogSource(
  ownership: NodeRouteLoggingOwnership,
): DeploymentRouteLogSource {
  const owner = NodeRouteLoggingOwnershipSchema.parse(ownership);
  return {
    sourceId: `nginx-security-${owner.nodeId}`,
    kind: 'security',
    scope: 'shared-security',
    owner: 'node-owned',
    writerId: `nginx-${owner.nodeId}`,
    file: owner.securityAccessFile,
    format: owner.securityFormat,
    semanticRevision: 'nginx-route-logs-v1',
    resetCapability: 'forbidden',
    retentionSeconds: owner.retentionSeconds,
    maxGenerations: owner.maxGenerations,
    maxBytes: owner.maxBytes,
    mode: 0o640,
    uid: owner.writerUid,
    gid: owner.writerGid,
  };
}

export function routeLogSources(input: {
  identity: ReleaseObservationIdentity;
  routeId: string;
  policy: DeploymentRouteLoggingPolicy;
  ownership: NodeRouteLoggingOwnership;
}): DeploymentRouteLogSource[] {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const owner = NodeRouteLoggingOwnershipSchema.parse(input.ownership);
  const binding = digest(canonicalJson({ identity, routeId: input.routeId }));
  const namespace = path.join(owner.logRoot, binding);
  if (
    owner.securityAccessFile === namespace ||
    owner.securityAccessFile.startsWith(`${namespace}/`)
  ) {
    throw new Error('shared security source must be outside the project log namespace');
  }
  const kinds: ReadonlyArray<'access' | 'error'> = ['access', 'error'];
  const projectSources: DeploymentRouteLogSource[] = kinds.map((kind) => ({
    sourceId: `nginx-${kind}-${binding}`,
    kind,
    scope: 'project',
    owner: 'node-owned',
    writerId: `nginx-${owner.nodeId}`,
    file: path.join(namespace, `${kind}.log`),
    format:
      kind === 'error'
        ? `nginx-error:${input.policy.ordinary.errorLevel}`
        : owner.accessFormat,
    semanticRevision: 'nginx-route-logs-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: owner.retentionSeconds,
    maxGenerations: owner.maxGenerations,
    maxBytes: owner.maxBytes,
    mode: 0o640,
    uid: owner.writerUid,
    gid: owner.writerGid,
  }));
  return [...projectSources, sharedSecurityRouteLogSource(owner)];
}

export function routeLogVariables(identity: ReleaseObservationIdentity, routeId: string) {
  const suffix = digest(canonicalJson({ identity, routeId })).slice(0, 16);
  return {
    ordinary: `$devkit_ordinary_${suffix}`,
    security: `$devkit_security_${suffix}`,
  };
}

/** Status-based complementary maps preserve scanner 444 while eliminating duplicate ordinary writes. */
export function renderRouteLogging(input: Parameters<typeof routeLogSources>[0]) {
  const sources = routeLogSources(input);
  const access = sources.find((source) => source.kind === 'access');
  const error = sources.find((source) => source.kind === 'error');
  const security = sources.find((source) => source.kind === 'security');
  if (!access || !error || !security)
    throw new Error('route source inventory incomplete');
  const variables = routeLogVariables(input.identity, input.routeId);
  return {
    http: `map $status ${variables.ordinary} { default 1; 444 0; }\nmap $status ${variables.security} { default 0; 444 1; }\n`,
    server: `    include ${input.ownership.securitySnippetFile};\n    access_log ${access.file} ${access.format} if=${variables.ordinary};\n    access_log ${security.file} ${security.format} if=${variables.security};\n    error_log ${error.file} ${input.policy.ordinary.errorLevel};\n`,
    sources,
  };
}

function verifiesStatusMap(
  text: string,
  variable: string,
  normal: string,
  scanner: string,
): boolean {
  const tree = parseEffectiveNginxConfig(text);
  const maps = nginxDescendants(tree.directives, 'map').filter(
    (entry) => entry.args.join(' ') === `$status ${variable}`,
  );
  const body = maps.length === 1 ? maps[0]?.children : null;
  return (
    !!body &&
    body.length === 2 &&
    body.some((entry) => entry.name === 'default' && entry.args.join(' ') === normal) &&
    body.some((entry) => entry.name === '444' && entry.args.join(' ') === scanner)
  );
}

export function inspectDeploymentRouteLogInventory(input: {
  identity: ReleaseObservationIdentity;
  routeId: string;
  domains: string[];
  policy: DeploymentRouteLoggingPolicy;
  ownership: NodeRouteLoggingOwnership;
  effectiveConfig: string;
  capturedAt: string;
  activatedAt?: string | null;
}): DeploymentRouteLogInventory {
  const sources = routeLogSources(input);
  const variables = routeLogVariables(input.identity, input.routeId);
  const reasons: string[] = [];
  const contexts: string[] = [];
  const servers = effectiveNginxServers(input.effectiveConfig).filter((server) =>
    input.domains.some((domain) => server.domains.includes(domain)),
  );
  const sections = [
    ...input.effectiveConfig.matchAll(/^# configuration file (.+):\r?$/gm),
  ];
  const snippetSection = sections.findIndex(
    (section) => section[1] === input.ownership.securitySnippetFile,
  );
  const marker = sections[snippetSection];
  const snippet =
    marker?.index !== undefined
      ? input.effectiveConfig
          .slice(marker.index + marker[0].length, sections[snippetSection + 1]?.index)
          .trim()
      : null;
  if (snippet === null || digest(snippet) !== input.ownership.securitySnippetSha256)
    reasons.push('security-snippet-owner-digest-unverified');
  if (servers.length === 0) reasons.push('missing-server');
  if (
    !verifiesStatusMap(input.effectiveConfig, variables.ordinary, '1', '0') ||
    !verifiesStatusMap(input.effectiveConfig, variables.security, '0', '1')
  )
    reasons.push('unverified-complementary-status-maps');
  for (const server of servers) {
    reasons.push(...server.unresolved);
    const scannerReturns = nginxDescendants(server.directives, 'return').filter(
      (entry) => entry.args[0] === '444',
    );
    if (scannerReturns.length === 0) reasons.push('scanner-444-protection-missing');
    for (const context of server.logging) {
      contexts.push(context.context);
      if (context.access.length !== 2)
        reasons.push(`ordinary/security-writer-count:${context.context}`);
      for (const source of sources) {
        if (source.kind === 'error') {
          if (
            context.error.length !== 1 ||
            context.error[0]?.file !== source.file ||
            context.error[0]?.level !== input.policy.ordinary.errorLevel
          )
            reasons.push(`error-writer-mismatch:${context.context}`);
        } else {
          const matches = context.access.filter(
            (entry) =>
              entry.file === source.file &&
              entry.format === source.format &&
              entry.condition ===
                (source.kind === 'security' ? variables.security : variables.ordinary),
          );
          if (
            matches.length !== 1 ||
            matches[0]?.options.some((option) => !option.startsWith('if='))
          )
            reasons.push(`${source.kind}-writer-mismatch:${context.context}`);
        }
      }
    }
  }
  const configSha256 = digest(
    canonicalJson({
      servers: servers.map((server) => server.directives),
      sources,
      securitySnippetSha256: input.ownership.securitySnippetSha256,
      variables,
    }),
  );
  const writerConfigSha256 = digest(
    canonicalJson({
      sources,
      destinations: [
        ...new Set(
          servers.flatMap((server) =>
            server.logging.map((context) =>
              canonicalJson({ access: context.access, error: context.error }),
            ),
          ),
        ),
      ].sort(),
      securitySnippetSha256: input.ownership.securitySnippetSha256,
      variables,
    }),
  );
  const inventorySha256 = digest(
    canonicalJson({
      nodeId: input.ownership.nodeId,
      deployment: input.identity,
      routeId: input.routeId,
      configSha256,
      sources,
    }),
  );
  return DeploymentRouteLogInventorySchema.parse({
    schema: 'deployment-route-log-inventory/v1',
    nodeId: input.ownership.nodeId,
    deployment: input.identity,
    routeId: input.routeId,
    configSha256,
    writerConfigSha256,
    inventorySha256,
    capturedAt: input.capturedAt,
    status: reasons.length === 0 ? 'verified' : 'unresolved',
    reasons: [...new Set(reasons)],
    contexts,
    sources,
    historicalBoundary: {
      kind: 'ownership-activation',
      from: input.activatedAt ?? null,
      earlier: 'gap',
    },
  });
}
