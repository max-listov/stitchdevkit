#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import { createDefaultNginxFragmentDriver } from '../route/driver.ts';
import { createCatalogHostRoutingInventoryReader } from '../route/routing.ts';
import { readSwitchedRouteEvidence } from '../route/switched-route-evidence.ts';
import { nodeOption, parseFixedNodeReleaseArguments } from './cli-arguments.ts';
import { reconcileNodeRouteLog, rotateNodeRouteLogs } from './log-rotation.ts';

/**
 * Rotates the owned route logs of this node by the size the node declared for them.
 *
 * Without options it rotates what reached its limit and prints one outcome per source; the exit code
 * is non-zero only when a source failed or waits for reconciliation. `--reconcile <source>` takes the
 * `--state-digest` a pending outcome printed and the operator's `--decision`.
 */
export async function runNodeLogRotate(input: {
  args: string[];
  write?: (value: string) => void;
  profileFile?: string;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--reconcile': 'string',
    '--state-digest': 'string',
    '--decision': 'string',
  });
  const write = input.write ?? console.log;
  const profile = await readHostAppsProfile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  const ownership = profile.routes?.logging;
  if (!ownership) {
    write(
      JSON.stringify({
        schema: 'node-log-rotation/v1',
        status: 'not-owned',
        sources: [],
      }),
    );
    return 0;
  }
  const catalog = await readHostAppsCatalog(path.join(profile.stateRoot, 'catalog.json'));
  const apps = await (await createInstalledHostAppsOperator()).snapshot();
  const driver = createDefaultNginxFragmentDriver(profile.routes?.executable);
  const snapshot = await createCatalogHostRoutingInventoryReader({
    nodeId: profile.nodeId,
    catalog,
    apps,
    driver,
    loggingOwnership: ownership,
    ...(profile.routes?.domainPolicies
      ? { domainPolicies: profile.routes.domainPolicies }
      : {}),
    throughSwitch: await readSwitchedRouteEvidence(profile.stateRoot),
  }).read();
  const inventories = snapshot.rows.map((row) => row.logging);
  const reconcile = options['--reconcile'];
  if (typeof reconcile === 'string') {
    write(
      JSON.stringify({
        schema: 'node-log-reconciliation/v1',
        ...(await reconcileNodeRouteLog({
          stateRoot: profile.stateRoot,
          ownership,
          inventories,
          sourceId: reconcile,
          stateDigest: nodeOption(z.string().min(1), options, '--state-digest'),
          decision: nodeOption(
            z.enum(['accept-performed', 'confirm-not-performed']),
            options,
            '--decision',
          ),
        })),
      }),
    );
    return 0;
  }
  const sources = await rotateNodeRouteLogs({
    stateRoot: profile.stateRoot,
    ownership,
    inventories,
    driver,
  });
  write(JSON.stringify({ schema: 'node-log-rotation/v1', status: 'checked', sources }));
  return sources.some(
    (source) => source.status === 'failed' || source.status === 'pending',
  )
    ? 1
    : 0;
}

if (import.meta.main)
  await runNodeCommandMain('node-log-rotate', () =>
    runNodeLogRotate({ args: Bun.argv.slice(2) }),
  );
