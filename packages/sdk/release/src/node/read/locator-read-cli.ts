#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { nodeOption, parseFixedNodeReleaseArguments } from '../release/cli-arguments.ts';
import { createCatalogHostRoutingInventoryReader } from '../route/routing.ts';
import { readSwitchedRouteEvidence } from '../route/switched-route-evidence.ts';
import {
  describeNodeLocatorAnswer,
  locateProjectDeployments,
  type NodeLocatorAnswer,
} from './locator.ts';

/**
 * The first command a consumer meets.
 *
 * It selects nothing beyond a project name — no path, no unit, no command — and
 * it changes nothing. Everything it prints is assembled from what the node
 * already keeps: its identity, the host catalog, the adapter snapshot and the
 * effective routing config.
 */
export async function runNodeLocatorRead(input: {
  args: string[];
  locate?: (projectId: string) => Promise<NodeLocatorAnswer>;
  write?: (value: string) => void;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--project': 'string',
    '--format': 'string',
  });
  const projectId = nodeOption(z.string().regex(/^[a-z0-9-]+$/), options, '--project');
  /*
   * A fixed-option command refuses what it does not know. Treating an
   * unrecognised format as "human" quietly answers a question nobody asked, and
   * a machine reader gets prose where it expected a document.
   */
  const format = nodeOption(z.enum(['human', 'json']), options, '--format', 'human');
  const answer = await (input.locate ?? locateInstalled)(projectId);
  const write = input.write ?? console.log;
  if (format === 'json') write(JSON.stringify(answer));
  else for (const line of describeNodeLocatorAnswer(answer)) write(line);
}

async function locateInstalled(projectId: string): Promise<NodeLocatorAnswer> {
  const profile = await readHostAppsProfile({});
  const catalogFile = path.join(profile.stateRoot, 'catalog.json');
  const catalog = await readHostAppsCatalog(catalogFile);
  const operator = await createInstalledHostAppsOperator();
  const apps = await operator.snapshot();
  /*
   * Routing evidence is optional on purpose: a node with no nginx, or one whose
   * config cannot be read, still answers about its deployments. An unreadable router
   * makes routes unknown, never a working state.
   */
  /*
   * Built and read inside one guard, because the reader refuses at construction
   * when the snapshot cannot be tied to this exact catalog revision — and a
   * transitional adapter never can, since it lists processes rather than
   * reading the catalog. That refusal used to escape as an uncaught error, so
   * the first command a consumer meets answered a plain question with a stack
   * trace and a dump of its own source. Unobserved routing is an answer;
   * crashing is not.
   */
  const routing = await (async () => {
    try {
      return await createCatalogHostRoutingInventoryReader({
        nodeId: profile.nodeId,
        catalog,
        apps,
        ...(profile.routes?.logging ? { loggingOwnership: profile.routes.logging } : {}),
        ...(profile.routes?.domainPolicies
          ? { domainPolicies: profile.routes.domainPolicies }
          : {}),
        throughSwitch: await readSwitchedRouteEvidence(profile.stateRoot),
      }).read();
    } catch {
      // tolerates: a routing reader that refuses (a snapshot not tied to this catalog) or a router config that cannot be read; locate answers with routes unknown.
      return null;
    }
  })();
  return locateProjectDeployments({
    projectId,
    catalog,
    apps,
    routing,
    nodeStateRoot: profile.stateRoot,
  });
}

if (import.meta.main)
  await runNodeCommandMain('node-locator-read', () =>
    runNodeLocatorRead({ args: Bun.argv.slice(2) }),
  );
