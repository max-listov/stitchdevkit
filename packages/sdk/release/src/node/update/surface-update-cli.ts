#!/usr/bin/env bun

import { z } from 'zod';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { nodeUpdateCancellation } from './cancellation.ts';
import { nodeUpdateExitCode } from './contract.ts';
import {
  holdNodeSurface,
  NodeSurfaceHoldReadError,
  NodeSurfaceHoldSchema,
  readNodeSurfaceHold,
  releaseNodeSurfaceHold,
} from './hold.ts';
import { NodeSurfaceUpdateSchema, type updateNodeSurface } from './surface-update.ts';
import { runNodeUpdate } from './update.ts';

/**
 * One command for the three things an operator does about the surface version:
 * take the update, look without taking it, and stop it during an incident.
 *
 * The hold lives beside the check rather than in its own command because they
 * are one decision with one state: a node whose version cannot be pinned is a
 * node nobody can reason about while something is on fire, and a lever kept in
 * a different place from the thing it stops is a lever nobody finds in time.
 */
export async function runNodeSurfaceUpdate(input: {
  args: string[];
  update?: typeof updateNodeSurface;
  write?: (value: string) => void;
  now?: Date;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--check': 'flag',
    '--hold': 'string',
    '--unhold': 'flag',
    '--runtime': 'string',
  });
  const write = input.write ?? console.log;
  const stateRoot = hostAppsPlatformPaths({}).stateRoot;
  const now = input.now ?? new Date();
  if (options['--hold'] !== undefined && options['--unhold'] !== undefined) {
    throw new NodeCliUsageError(
      '--hold and --unhold are opposites; give one of them',
      null,
    );
  }
  if (options['--hold'] !== undefined) {
    const hold = await holdNodeSurface({
      stateRoot,
      reason: nodeOption(NodeSurfaceHoldSchema.shape.reason, options, '--hold'),
      version: null,
      now,
    });
    write(JSON.stringify(hold));
    return 0;
  }
  if (options['--unhold'] !== undefined) {
    let held: Awaited<ReturnType<typeof readNodeSurfaceHold>>;
    let invalid = false;
    try {
      held = await readNodeSurfaceHold(stateRoot);
    } catch (error) {
      if (!(error instanceof NodeSurfaceHoldReadError) || error.code !== 'hold-invalid')
        throw error;
      held = null;
      invalid = true;
    }
    const removed = await releaseNodeSurfaceHold(stateRoot);
    write(
      JSON.stringify({
        schema: 'node-surface-hold-released/v1',
        released: removed,
        was: held,
        ...(invalid ? { priorState: 'invalid' } : {}),
      }),
    );
    return 0;
  }
  const request = {
    now,
    ...(options['--check'] === undefined ? {} : { dryRun: true }),
    ...(options['--runtime'] === undefined
      ? {}
      : { runtime: nodeOption(z.string().min(1), options, '--runtime') }),
  };
  const cancellation = nodeUpdateCancellation();
  try {
    if (input.update) {
      const result = await input.update({ ...request, signal: cancellation.signal });
      write(JSON.stringify(result));
      return ['current', 'updated', 'available'].includes(result.status)
        ? 0
        : result.status === 'held'
          ? 3
          : 1;
    }
    const result = await runNodeUpdate({
      sourcePolicy: 'bound-store',
      request: {
        mode: request.dryRun ? 'check' : 'apply',
        ...(request.runtime ? { runtime: request.runtime } : {}),
      },
      now,
      signal: cancellation.signal,
    });
    write(
      JSON.stringify(
        NodeSurfaceUpdateSchema.parse({
          schema: 'node-surface-update/v1',
          status:
            result.status === 'incomplete-source' || result.status === 'busy'
              ? 'unavailable'
              : result.status === 'cancelled'
                ? 'failed'
                : result.status,
          installedVersion: result.observedVersion,
          availableVersion: result.target?.version ?? null,
          resolvesFrom: result.target ? 'signed-origin' : 'nothing',
          detail: result.detail,
          checkedAt: result.checkedAt,
          hold: await readNodeSurfaceHold(stateRoot),
        }),
      ),
    );
    return nodeUpdateExitCode(result);
  } finally {
    cancellation.dispose();
  }
}

if (import.meta.main)
  await runNodeCommandMain(
    'node-surface-update',
    () => runNodeSurfaceUpdate({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
