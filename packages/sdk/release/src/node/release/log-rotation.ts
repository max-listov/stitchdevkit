import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import type {
  DeploymentRouteLogInventory,
  NodeRouteLoggingOwnership,
} from '../../contract/route-logging.ts';
import {
  initializeOwnedLogGenerations,
  resumeOwnedRouteLogRotation,
  rotateOwnedRouteLog,
} from '../logs/log-generation-owner.ts';
import { reconcileOwnedLogAction } from '../logs/log-generation-reconcile.ts';
import { ownedLogStateFile, readOwnedLogState } from '../logs/log-generation-storage.ts';
import { grantWriterSearch } from '../route/route-log-directories.ts';
import type { inspectRouteLogWriters } from '../route/route-log-writer.ts';
import { routeLogGenerationConfigDigest } from '../route/route-logging.ts';

/** One owned log source of a verified route, with what a rotation of it needs. */
interface RouteLogTarget {
  inventory: DeploymentRouteLogInventory;
  source: DeploymentRouteLogInventory['sources'][number];
}

type NodeLogRotationOutcome =
  | { status: 'below-limit'; sourceId: string; bytes: number; rotateAt: number }
  | { status: 'rotated'; sourceId: string; bytes: number; generations: number }
  /** A rotation an earlier run renamed and could not reopen, finished now that the writer followed. */
  | { status: 'resumed'; sourceId: string; bytes: number; generations: number }
  | {
      /** A crash left an action half done; an operator accepts or refuses its effect by digest. */
      status: 'pending';
      sourceId: string;
      action: string;
      stateDigest: string;
    }
  | { status: 'failed'; sourceId: string; detail: string };

/** The project-scope sources of every route whose log inventory the node verified. */
function rotatableTargets(
  inventories: readonly (DeploymentRouteLogInventory | null | undefined)[],
): RouteLogTarget[] {
  return inventories.flatMap((inventory) =>
    inventory?.status !== 'verified'
      ? []
      : inventory.sources
          .filter(
            (source) =>
              source.scope === 'project' && source.resetCapability === 'preserve-inode',
          )
          .map((source) => ({ inventory, source })),
  );
}

function bindingOf(input: {
  stateRoot: string;
  ownership: NodeRouteLoggingOwnership;
  target: RouteLogTarget;
  now?: () => Date;
}) {
  return {
    stateRoot: input.stateRoot,
    source: input.target.source,
    configDigest: routeLogGenerationConfigDigest({
      source: input.target.source,
      inventory: input.target.inventory,
      ownership: input.ownership,
    }),
    ...(input.now ? { now: input.now } : {}),
  };
}

/**
 * Rotates every owned route log that reached the size its node allows, and says what became of each.
 *
 * Nothing here chooses a file: the sources are the verified inventories of the node's own routes, the
 * limit is the one the node declared, and a source whose last action is ambiguous is reported with the
 * digest that reconciliation needs instead of being touched again.
 *
 * Every existing source's directories are made searchable by the writer on every run, not only the one
 * being rotated: a reopen is signalled to the writer as a whole, so each worker opens every log it
 * writes again, and a directory it cannot enter turns each rotation of a neighbour into a refusal in
 * the writer's own error log.
 */
export async function rotateNodeRouteLogs(input: {
  stateRoot: string;
  ownership: NodeRouteLoggingOwnership;
  inventories: readonly (DeploymentRouteLogInventory | null | undefined)[];
  driver: { reopenLogs(): Promise<void> };
  /** Proves the writer reopened the file; the nginx writer inspector unless the caller owns the writer. */
  inspect?: typeof inspectRouteLogWriters;
  now?: () => Date;
}): Promise<NodeLogRotationOutcome[]> {
  const outcomes: NodeLogRotationOutcome[] = [];
  for (const target of rotatableTargets(input.inventories)) {
    const { source } = target;
    const binding = bindingOf({ ...input, target });
    const rotation = {
      ...binding,
      logRoot: input.ownership.logRoot,
      reopen: () => input.driver.reopenLogs(),
      ...(input.inspect ? { inspect: input.inspect } : {}),
    };
    try {
      const ledger = ownedLogStateFile(input.stateRoot, source.sourceId);
      const recorded = await readOwnedLogState(ledger);
      /*
       * An action left half done is settled before anything else about the file is asked: a rename
       * the ledger proves is finished, anything less is named with the digest reconciliation needs.
       */
      if (recorded?.pending) {
        const resumed = await resumeOwnedRouteLogRotation(rotation);
        if (resumed !== null) {
          outcomes.push({
            status: 'resumed',
            sourceId: source.sourceId,
            bytes: resumed.generations.at(-2)?.size ?? 0,
            generations: resumed.generations.length,
          });
          continue;
        }
        outcomes.push({
          status: 'pending',
          sourceId: source.sourceId,
          action: recorded.pending.action,
          stateDigest: canonicalDigest(recorded),
        });
        continue;
      }
      const attributes = await lstatOrNull(source.file);
      if (attributes !== null)
        await grantWriterSearch({
          file: source.file,
          logRoot: input.ownership.logRoot,
          uid: source.uid,
        });
      /*
       * A generation the ledger can seal is bounded by the node's limit, so a file is rotated at half of
       * it: the other half is what the log may grow by before the next check.
       */
      const rotateAt = Math.floor(source.maxBytes / 2);
      if (attributes === null || attributes.size < rotateAt) {
        outcomes.push({
          status: 'below-limit',
          sourceId: source.sourceId,
          bytes: attributes?.size ?? 0,
          rotateAt,
        });
        continue;
      }
      if (recorded === null) await initializeOwnedLogGenerations(binding);
      const rotated = await rotateOwnedRouteLog(rotation);
      outcomes.push({
        status: 'rotated',
        sourceId: source.sourceId,
        bytes: attributes.size,
        generations: rotated.generations.length,
      });
    } catch (error) {
      outcomes.push({
        status: 'failed',
        sourceId: source.sourceId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcomes;
}

/** Accepts or refuses the effect of one ambiguous action on one source, by the digest the report named. */
export async function reconcileNodeRouteLog(input: {
  stateRoot: string;
  ownership: NodeRouteLoggingOwnership;
  inventories: readonly (DeploymentRouteLogInventory | null | undefined)[];
  sourceId: string;
  stateDigest: string;
  decision: 'accept-performed' | 'confirm-not-performed';
  now?: () => Date;
}): Promise<{ sourceId: string; generations: number }> {
  const target = rotatableTargets(input.inventories).find(
    (candidate) => candidate.source.sourceId === input.sourceId,
  );
  if (!target) throw new Error(`no verified owned route log is named ${input.sourceId}`);
  const state = await reconcileOwnedLogAction({
    ...bindingOf({ ...input, target }),
    reviewedStateDigest: input.stateDigest,
    decision: input.decision,
  });
  return { sourceId: input.sourceId, generations: state.generations.length };
}
