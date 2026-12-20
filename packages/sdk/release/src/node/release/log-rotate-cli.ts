#!/usr/bin/env bun

import path from 'node:path';
import { z } from 'zod';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { createInstalledHostAppsOperator } from '../../host-apps/runtime.ts';
import { rotateAllManagedLaunchdLogs } from '../../supervisor/launchd-log-maintenance.ts';
import {
  type LaunchdLogRotationOutcome,
  rotateLaunchdProcessLogs,
} from '../../supervisor/launchd-log-rotation.ts';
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
function serializeProcessLogOutcome(outcome: LaunchdLogRotationOutcome) {
  if (outcome.status === 'failed') {
    return { status: outcome.status, file: outcome.file, detail: outcome.detail };
  }
  return outcome;
}

function resolveLaunchdProcessLogDir(input: {
  profileFile?: string;
  processLogDir?: string;
  stateRoot: string;
}): string {
  if (input.processLogDir) return input.processLogDir;
  if (input.profileFile) {
    return path.join(path.dirname(input.stateRoot), 'logs', 'process');
  }
  const logRoot =
    hostAppsPlatformPaths({ platform: 'darwin' }).residentLogRoot ??
    path.join(path.dirname(input.stateRoot), 'logs');
  return path.join(logRoot, 'process');
}

export async function runNodeLogRotate(input: {
  args: string[];
  write?: (value: string) => void;
  profileFile?: string;
  processLogDir?: string;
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
  const reconcile = options['--reconcile'];
  const ownership = profile.routes?.logging;
  const processLogs =
    profile.mode === 'launchd' && typeof reconcile !== 'string'
      ? (input.processLogDir
          ? await rotateLaunchdProcessLogs(input.processLogDir)
          : await rotateAllManagedLaunchdLogs(
              path.dirname(
                resolveLaunchdProcessLogDir({
                  stateRoot: profile.stateRoot,
                  ...(input.profileFile ? { profileFile: input.profileFile } : {}),
                }),
              ),
            )
        ).map(serializeProcessLogOutcome)
      : undefined;
  if (!ownership) {
    if (processLogs !== undefined) {
      write(
        JSON.stringify({
          schema: 'node-log-rotation/v1',
          status: 'checked',
          sources: [],
          processLogs,
        }),
      );
      return processLogs.some((entry) => entry.status === 'failed') ? 1 : 0;
    }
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
  write(
    JSON.stringify({
      schema: 'node-log-rotation/v1',
      status: 'checked',
      sources,
      ...(processLogs !== undefined ? { processLogs } : {}),
    }),
  );
  return sources.some(
    (source) => source.status === 'failed' || source.status === 'pending',
  ) ||
    (processLogs?.some((entry) => entry.status === 'failed') ?? false)
    ? 1
    : 0;
}

if (import.meta.main)
  await runNodeCommandMain('node-log-rotate', () =>
    runNodeLogRotate({ args: Bun.argv.slice(2) }),
  );
