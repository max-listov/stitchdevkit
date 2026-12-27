import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { effectiveNginxServers } from '../nginx/nginx-effective-logging.ts';
import { parseEffectiveNginxConfig } from '../nginx/nginx-grammar.ts';
import { resolveNginxProxyUpstream } from '../nginx/nginx-upstreams.ts';
import { cutoverDomainServers } from './domain-cutover.ts';
import type { NginxFragmentDriver } from './driver.ts';
import type { DeploymentRouteOutcome } from './plan.ts';
import { readNodeRouteRegistry } from './registry.ts';
import type { DeploymentRouteCheckpoint } from './schema.ts';
import {
  type DeploymentRoutePredecessor,
  DeploymentRoutePredecessorSchema,
} from './schema.ts';

/** Called under the node reload lock. A stale file is never retired as our predecessor. */
export async function prepareRouteCheckpoint(input: {
  file: string;
  includeRoot: string;
  identity: ReleaseObservationIdentity;
  driver: NginxFragmentDriver;
  effectiveText: string;
  installedSha256: string;
  stateRoot?: string;
  domains: string[];
  upstreams: string[];
  domainAccepted: boolean;
  predecessor?: DeploymentRoutePredecessor;
}): Promise<
  | { checkpoint: DeploymentRouteCheckpoint }
  | Extract<DeploymentRouteOutcome, { status: 'refused' }>
> {
  const checkpoint: DeploymentRouteCheckpoint = {
    file: input.file,
    previousContents: await input.driver.readFragment(input.file),
    installedSha256: input.installedSha256,
    retired: [],
  };
  if (input.stateRoot) {
    const registry = await readNodeRouteRegistry(input.stateRoot);
    checkpoint.registry = {
      stateRoot: input.stateRoot,
      identity: input.identity,
      domains: input.domains,
      installedSha256: input.installedSha256,
      previousRoutes: registry.routes.filter(
        (one) =>
          canonicalJson(one.identity) === canonicalJson(input.identity) &&
          one.domains.some((domain) => input.domains.includes(domain)),
      ),
    };
    for (const route of registry.routes) {
      if (!route.domains.some((domain) => input.domains.includes(domain))) continue;
      if (canonicalJson(route.identity) !== canonicalJson(input.identity))
        return {
          status: 'refused',
          reason: 'domain-ownership-undeclared',
          detail: 'Another deployment already owns a fragment for this domain',
          changed: [],
        };
      if (
        route.file === input.file ||
        checkpoint.retired?.some((one) => one.file === route.file)
      )
        continue;
      if (!route.file.startsWith(`${input.includeRoot}${path.sep}`))
        return {
          status: 'refused',
          reason: 'config-value-unsafe',
          detail: 'A recorded route fragment escapes the node include directory',
          changed: [],
        };
      const previousContents = await input.driver.readFragment(route.file);
      if (previousContents !== null && sha256Hex(previousContents) !== route.sha256)
        return {
          status: 'refused',
          reason: 'foreign-config-changed',
          detail: 'The recorded predecessor fragment has changed since it was verified',
          changed: [route.file],
        };
      if (previousContents !== null)
        checkpoint.retired?.push({ file: route.file, previousContents });
    }
  }
  if (input.predecessor) {
    const predecessor = DeploymentRoutePredecessorSchema.parse(input.predecessor);
    const predecessorFile = input.driver.canonicalFile
      ? await input.driver.canonicalFile(predecessor.file)
      : predecessor.file;
    if (predecessorFile === input.file)
      return {
        status: 'refused',
        reason: 'config-value-unsafe',
        detail: 'The predecessor and new fragment must be distinct files',
        changed: [],
      };
    const previousContents = await input.driver.readFragment(predecessorFile);
    if (
      !input.domainAccepted ||
      previousContents === null ||
      sha256Hex(previousContents) !== predecessor.sha256
    )
      return {
        status: 'refused',
        reason: 'foreign-config-changed',
        detail:
          'The explicit predecessor vhost no longer has its reviewed bytes or accepted domain policy',
        changed: [predecessorFile],
      };
    const aliases = new Map<string, string>();
    for (const server of effectiveNginxServers(input.effectiveText))
      aliases.set(
        server.file,
        input.driver.canonicalFile
          ? await input.driver.canonicalFile(server.file)
          : server.file,
      );
    const effectiveFile =
      [...aliases].find(([, physical]) => physical === predecessorFile)?.[0] ??
      predecessorFile;
    const closure = { file: effectiveFile, contents: previousContents };
    const tree = parseEffectiveNginxConfig(input.effectiveText, closure);
    const allServers = effectiveNginxServers(input.effectiveText, closure);
    const partial = predecessor.scope === 'domain-servers';
    const servers = partial
      ? allServers.filter((one) =>
          one.domains.some((domain) => input.domains.includes(domain)),
        )
      : allServers;
    const domains = [...new Set(servers.flatMap((one) => one.domains))].sort();
    const endpoints = (values: string[]) =>
      values.map((one) => {
        const resolved = resolveNginxProxyUpstream(input.effectiveText, one);
        if (!resolved) throw new Error('domain-cutover-upstream-unverifiable');
        return new URL(resolved).origin;
      });
    const upstreams = [
      ...new Set(endpoints(servers.flatMap((one) => one.upstreams))),
    ].sort();
    /* A route of files proxies nowhere, so a predecessor it replaces proxies nowhere either. */
    const expectedUpstreams = [
      ...new Set(endpoints(input.upstreams.filter((one) => !one.startsWith('file://')))),
    ].sort();
    if (
      tree.unresolved.length > 0 ||
      (!partial && tree.directives.some((one) => one.name !== 'server')) ||
      (!partial && canonicalJson(domains) !== canonicalJson([...input.domains].sort())) ||
      (partial && !input.domains.every((domain) => domains.includes(domain))) ||
      canonicalJson(upstreams) !== canonicalJson(expectedUpstreams)
    )
      return {
        status: 'refused',
        reason: 'fragment-unverifiable',
        detail:
          'The predecessor contains domains or upstreams outside this exact cutover',
        changed: [],
      };
    const installedContents = partial
      ? cutoverDomainServers({
          contents: previousContents,
          file: predecessorFile,
          domains: input.domains,
        })
      : undefined;
    if (!checkpoint.retired?.some((one) => one.file === predecessorFile))
      checkpoint.retired?.push({
        file: predecessorFile,
        previousContents,
        ...(installedContents === undefined ? {} : { installedContents }),
      });
  }
  if (checkpoint.retired?.length === 0) delete checkpoint.retired;
  const replaced = new Set([
    checkpoint.file,
    ...(checkpoint.retired ?? []).map((one) => one.file),
  ]);
  for (const server of effectiveNginxServers(input.effectiveText)) {
    const physical = input.driver.canonicalFile
      ? await input.driver.canonicalFile(server.file)
      : server.file;
    if (
      server.domains.some((domain) => input.domains.includes(domain)) &&
      !replaced.has(physical)
    ) {
      return {
        status: 'refused',
        reason: 'domain-ownership-undeclared',
        detail: 'An existing vhost for this domain requires an explicit reviewed cutover',
        changed: [...new Set(server.directives.map((one) => one.file))],
      };
    }
  }
  return { checkpoint };
}
